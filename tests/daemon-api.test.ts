import { AgentNetworks } from '../src/main/services/agent-network'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-daemon-api-${process.pid}`)
  return {
    app: {
      getPath: (_name: string) => dir,
      on: () => {},
      getName: () => 'adf-daemon-api-test',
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

// Claude sign-in runs the user's Claude Code; never spawn the real binary here.
const claudeAuth = vi.hoisted(() => {
  type Status = Record<string, unknown>
  const state = {
    status: { authenticated: false, installed: true, version: '2.1.250' } as Status,
    calls: [] as string[],
    finish: null as null | (() => void),
  }
  const manager = {
    getAuthStatus: async () => state.status,
    isAuthenticated: async () => state.status.authenticated === true,
    startAuthFlowDetached: async () => {
      state.calls.push('start')
      const completion = new Promise<void>(resolve => { state.finish = resolve })
      return { url: 'https://claude.ai/oauth/authorize?code=true&state=s', completion }
    },
    submitCode: (code: string) => {
      if (!state.finish) throw new Error('No Claude sign-in is in progress.')
      state.calls.push(`code ${code}`)
    },
    cancelAuthFlow: () => { state.calls.push('cancel'); state.finish = null },
    logout: async () => { state.calls.push('logout') },
  }
  return { state, manager }
})
vi.mock('../src/main/providers/claude-subscription/auth-manager', () => ({ getClaudeAuthManager: () => claudeAuth.manager }))
vi.mock('../src/main/providers/claude-subscription', () => ({
  getClaudeAuthManager: () => claudeAuth.manager,
  listClaudeSubscriptionModels: async () => ({ models: ['claude-opus-5-5', 'claude-sonnet-5-5'] }),
}))

import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { AgentExecutor } from '../src/main/runtime/agent-executor'
import {
  clearAllUmbilicalReplayBuffers,
  createUmbilicalReplayBuffer,
  registerUmbilicalReplayBuffer,
} from '../src/main/runtime/umbilical-replay-buffer'
import type { ComputeEnvInfo } from '../src/main/services/podman.service'
import { getTokenUsageService } from '../src/main/services/token-usage.service'

const servers: Array<{ close: () => Promise<unknown> }> = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  clearAllUmbilicalReplayBuffers()
})

describe('daemon HTTP API', () => {
  it('stops gracefully on POST /daemon/shutdown from this machine only', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    let requested = 0
    const server = createDaemonHttpApi(runtime, { requestShutdown: () => { requested++ } })
    servers.push(server)
    const remote = await server.inject({ method: 'POST', url: '/daemon/shutdown', remoteAddress: '10.0.0.9' })
    expect(remote.statusCode).toBe(403)
    const local = await server.inject({ method: 'POST', url: '/daemon/shutdown', remoteAddress: '127.0.0.1' })
    expect(local.statusCode).toBe(202)
    expect(local.json()).toMatchObject({ accepted: true, pid: process.pid })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(requested).toBe(1)
    const without = createDaemonHttpApi(runtime)
    servers.push(without)
    expect((await without.inject({ method: 'POST', url: '/daemon/shutdown', remoteAddress: '127.0.0.1' })).statusCode).toBe(405)
  })

  it('serves the static OpenAPI document', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const response = await server.inject({ method: 'GET', url: '/openapi.json' })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('application/json')

    const spec = response.json()
    expect(spec.openapi).toBe('3.1.0')
    expect(spec.info).toEqual(expect.objectContaining({
      title: 'ADF Daemon API',
      version: expect.any(String),
    }))
    expect(spec.paths).toEqual(expect.objectContaining({
      '/admin/mcp/packages': expect.any(Object),
      '/admin/sandbox/packages': expect.any(Object),
      '/agents/{id}/chat': expect.any(Object),
      '/agents/{id}/identity/{purpose}': expect.any(Object),
      '/agents/{id}/mcp/credentials': expect.any(Object),
      '/compute/containers/{name}': expect.any(Object),
      '/compute/setup': expect.any(Object),
      '/events': expect.any(Object),
      '/network/mesh': expect.any(Object),
      '/network/server': expect.any(Object),
      '/runtime/token-count': expect.any(Object),
      '/runtime/usage': expect.any(Object),
    }))
  })

  it('exposes and updates daemon settings', async () => {
    const data: Record<string, unknown> = {
      trackedDirectories: ['/tmp/agents'],
      meshEnabled: true,
    }
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const server = createDaemonHttpApi(runtime, {
      settingsStore: {
        filePath: '/tmp/adf-settings.json',
        get: key => data[key],
        set: (key, value) => { data[key] = value },
        getAll: () => ({ ...data }),
        update: values => { Object.assign(data, values) },
      },
    })
    servers.push(server)

    const all = await server.inject({ method: 'GET', url: '/settings' })
    expect(all.statusCode).toBe(200)
    expect(all.json()).toEqual({
      filePath: '/tmp/adf-settings.json',
      settings: {
        trackedDirectories: ['/tmp/agents'],
        meshEnabled: true,
      },
    })

    const one = await server.inject({ method: 'GET', url: '/settings/meshEnabled' })
    expect(one.statusCode).toBe(200)
    expect(one.json()).toEqual({ key: 'meshEnabled', value: true })

    const updated = await server.inject({
      method: 'PUT',
      url: '/settings/meshEnabled',
      payload: { value: false },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toEqual({ key: 'meshEnabled', value: false })

    const patched = await server.inject({
      method: 'PATCH',
      url: '/settings',
      payload: { meshPort: 7296 },
    })
    expect(patched.statusCode).toBe(200)
    expect(patched.json()).toEqual(expect.objectContaining({
      settings: expect.objectContaining({ meshEnabled: false, meshPort: 7296 }),
    }))
  })

  it('rejects writes to trust/identity-critical settings keys', async () => {
    const data: Record<string, unknown> = { meshEnabled: true }
    const set = vi.fn((key: string, value: unknown) => { data[key] = value })
    const update = vi.fn((values: Record<string, unknown>) => { Object.assign(data, values) })
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const server = createDaemonHttpApi(runtime, {
      settingsStore: {
        filePath: '/tmp/adf-settings.json',
        get: key => data[key],
        set,
        getAll: () => ({ ...data }),
        update,
      },
    })
    servers.push(server)
    // The daemon notes the agents of the first run with approvals for itself.
    expect(set.mock.calls.map(([key]) => key)).toEqual(['mcpServerAccess'])
    set.mockClear()

    const trustPut = await server.inject({
      method: 'PUT',
      url: '/settings/trustedDaemonEncKeys',
      payload: { value: ['attacker-public-key'] },
    })
    expect(trustPut.statusCode).toBe(403)
    expect(trustPut.json()).toEqual({
      error: 'Settings key "trustedDaemonEncKeys" cannot be written through the daemon API.',
      code: 'setting_not_writable',
    })
    expect(set).not.toHaveBeenCalled()

    const secretPut = await server.inject({
      method: 'PUT',
      url: '/settings/runtimeEncPrivateKey',
      payload: { value: 'attacker-key-material' },
    })
    expect(secretPut.statusCode).toBe(403)
    expect(set).not.toHaveBeenCalled()

    // Studio's secret-storage choice is the user's, made in Studio: never set over HTTP (single key or bulk).
    const policyPut = await server.inject({ method: 'PUT', url: '/settings/secretStoragePolicy', payload: { value: 'plaintext' } })
    expect(policyPut.statusCode).toBe(403)
    const policyPatch = await server.inject({ method: 'PATCH', url: '/settings', payload: { secretStoragePolicy: 'plaintext' } })
    expect(policyPatch.statusCode).toBe(403)
    expect(set).not.toHaveBeenCalled()
    expect(data.secretStoragePolicy).toBeUndefined()

    // Owner and daemon identity state that only the daemon's own code records.
    for (const key of ['ownerSeedBackupConfirmed', 'daemonLegacyRuntimeDids']) {
      const put = await server.inject({ method: 'PUT', url: `/settings/${key}`, payload: { value: true } })
      const patch = await server.inject({ method: 'PATCH', url: '/settings', payload: { [key]: true } })
      for (const refused of [put, patch]) {
        expect(refused.statusCode, key).toBe(403)
        expect(refused.json().code, key).toBe('setting_not_writable')
      }
    }
    expect(set).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()

    // Bulk PATCH containing any denied key is rejected wholesale — no
    // partial application of the allowed keys.
    const bulk = await server.inject({
      method: 'PATCH',
      url: '/settings',
      payload: { meshPort: 7296, trustedDaemonEncKeys: ['attacker-public-key'] },
    })
    expect(bulk.statusCode).toBe(403)
    expect(update).not.toHaveBeenCalled()
    expect(data.trustedDaemonEncKeys).toBeUndefined()
    expect(data.meshPort).toBeUndefined()

    const normalPut = await server.inject({
      method: 'PUT',
      url: '/settings/meshPort',
      payload: { value: 7300 },
    })
    expect(normalPut.statusCode).toBe(200)
    expect(normalPut.json()).toEqual({ key: 'meshPort', value: 7300 })
    expect(set).toHaveBeenCalledWith('meshPort', 7300)
  })

  it('exposes compute status when the daemon host provides a compute service', async () => {
    let status: ComputeEnvInfo = {
      status: 'stopped',
      containerName: 'adf-mcp',
      activeAgents: [],
    }
    let stopAllCalled = 0
    const containerActions: string[] = []
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const server = createDaemonHttpApi(runtime, {
      computeService: {
        getStatus: () => status,
        listContainers: async () => [{ name: 'adf-mcp', status: status.status, running: status.status === 'running' }],
        ensureRunning: async () => { status = { ...status, status: 'running' } },
        stop: async () => { status = { ...status, status: 'stopped' } },
        stopAll: async () => {
          stopAllCalled++
          status = { ...status, status: 'stopped' }
        },
        destroy: async () => {
          containerActions.push('destroy-shared')
          status = { ...status, status: 'stopped' }
        },
        startContainer: async (name) => {
          containerActions.push(`start:${name}`)
          return true
        },
        stopContainer: async (name) => {
          containerActions.push(`stop:${name}`)
          return true
        },
        destroyContainer: async (name) => {
          containerActions.push(`destroy:${name}`)
          return true
        },
        getContainerDetail: async (name) => ({ name, processes: 'ps', packages: 'packages', workspace: 'workspace', info: 'info' }),
        getExecLog: (name) => [{ containerName: name ?? 'all', command: 'node -v', exitCode: 0 }],
        setup: async (step) => ({ success: true, step }),
      },
    })
    servers.push(server)

    const before = await server.inject({ method: 'GET', url: '/compute/status' })
    expect(before.statusCode).toBe(200)
    expect(before.json()).toEqual(expect.objectContaining({ status: 'stopped', containerName: 'adf-mcp' }))

    const start = await server.inject({ method: 'POST', url: '/compute/start' })
    expect(start.statusCode).toBe(200)
    expect(start.json()).toEqual(expect.objectContaining({ status: 'running' }))

    const containers = await server.inject({ method: 'GET', url: '/compute/containers' })
    expect(containers.statusCode).toBe(200)
    expect(containers.json()).toEqual({ containers: [{ name: 'adf-mcp', status: 'running', running: true }] })

    const stop = await server.inject({ method: 'POST', url: '/compute/stop' })
    expect(stop.statusCode).toBe(200)
    expect(stop.json()).toEqual(expect.objectContaining({ status: 'stopped' }))
    expect(stopAllCalled).toBe(1)

    const detail = await server.inject({ method: 'GET', url: '/compute/containers/adf-mcp' })
    expect(detail.statusCode).toBe(200)
    expect(detail.json()).toEqual(expect.objectContaining({ success: true, name: 'adf-mcp', processes: 'ps' }))
    const execLog = await server.inject({ method: 'GET', url: '/compute/exec-log?name=adf-mcp' })
    expect(execLog.statusCode).toBe(200)
    expect(execLog.json()).toEqual({ entries: [expect.objectContaining({ containerName: 'adf-mcp', command: 'node -v' })] })
    await server.inject({ method: 'POST', url: '/compute/containers/adf-mcp/start' })
    await server.inject({ method: 'POST', url: '/compute/containers/adf-mcp/stop' })
    await server.inject({ method: 'POST', url: '/compute/containers/adf-mcp/destroy' })
    const destroy = await server.inject({ method: 'POST', url: '/compute/destroy' })
    expect(destroy.statusCode).toBe(200)
    const setup = await server.inject({ method: 'POST', url: '/compute/setup', payload: { step: 'check' } })
    expect(setup.statusCode).toBe(200)
    expect(setup.json()).toEqual({ success: true, step: 'check' })
    expect(containerActions).toEqual(['start:adf-mcp', 'stop:adf-mcp', 'destroy:adf-mcp', 'destroy-shared'])
  })

  it('exposes network mesh and mesh server admin surfaces', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const calls: string[] = []
    let meshEnabled = false
    let serverRunning = false
    const server = createDaemonHttpApi(runtime, {
      networkService: {
        getStatus: () => ({ meshEnabled, meshServerRunning: serverRunning, agents: [] }),
        enableMesh: () => {
          calls.push('mesh:enable')
          meshEnabled = true
          return { success: true, meshEnabled }
        },
        disableMesh: () => {
          calls.push('mesh:disable')
          meshEnabled = false
          return { success: true, meshEnabled }
        },
        getRecentTools: (limit) => ({ '/tmp/agent-1.adf': [{ name: 'fs_read', timestamp: 1, limit }] }),
        getServerStatus: () => ({ running: serverRunning, port: 7295, host: '127.0.0.1' }),
        startServer: () => {
          calls.push('server:start')
          serverRunning = true
          return { success: true, running: serverRunning, port: 7295, host: '127.0.0.1' }
        },
        stopServer: () => {
          calls.push('server:stop')
          serverRunning = false
          return { success: true, running: serverRunning, port: 7295, host: '127.0.0.1' }
        },
        restartServer: () => {
          calls.push('server:restart')
          serverRunning = true
          return { success: true, running: serverRunning, port: 7295, host: '127.0.0.1' }
        },
        getLanAddresses: () => ['192.168.1.2'],
        getDiscoveredRuntimes: () => [{ id: 'peer-1', url: 'http://192.168.1.3:7295' }],
      },
    })
    servers.push(server)

    expect((await server.inject({ method: 'GET', url: '/network/mesh' })).json()).toEqual({ meshEnabled: false, meshServerRunning: false, agents: [] })
    expect((await server.inject({ method: 'POST', url: '/network/mesh/enable' })).json()).toEqual({ success: true, meshEnabled: true })
    expect((await server.inject({ method: 'POST', url: '/network/server/start' })).json()).toEqual(expect.objectContaining({ success: true, running: true }))
    expect((await server.inject({ method: 'GET', url: '/network/server' })).json()).toEqual({ running: true, port: 7295, host: '127.0.0.1' })
    expect((await server.inject({ method: 'GET', url: '/network/mesh/recent-tools?limit=3' })).json()).toEqual({
      tools: { '/tmp/agent-1.adf': [{ name: 'fs_read', timestamp: 1, limit: 3 }] },
    })
    expect((await server.inject({ method: 'GET', url: '/network/mesh/lan-addresses' })).json()).toEqual({ addresses: ['192.168.1.2'] })
    expect((await server.inject({ method: 'GET', url: '/network/mesh/discovered-runtimes' })).json()).toEqual({
      runtimes: [{ id: 'peer-1', url: 'http://192.168.1.3:7295' }],
    })
    await server.inject({ method: 'POST', url: '/network/server/restart' })
    await server.inject({ method: 'POST', url: '/network/server/stop' })
    await server.inject({ method: 'POST', url: '/network/mesh/disable' })
    expect(calls).toEqual(['mesh:enable', 'server:start', 'server:restart', 'server:stop', 'mesh:disable'])
  })

  it('exposes package admin surfaces for mcp, adapters, and sandbox packages', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const mcpPackages: Record<string, { package: string; version: string; command: string; installPath: string; installedAt: number; runtime?: 'npm' | 'uvx' }> = {}
    const pythonPackages: typeof mcpPackages = {}
    const adapterPackages: typeof mcpPackages = {}
    const sandboxPackages: Record<string, { name: string; version: string; installedAt: number; size_mb: number }> = {}
    const makeInstalled = (packageName: string, runtimeName?: 'npm' | 'uvx') => ({
      package: packageName,
      version: '1.0.0',
      command: 'node',
      installPath: `/tmp/${packageName.replace(/[/@]/g, '_')}`,
      installedAt: 123,
      ...(runtimeName ? { runtime: runtimeName } : {}),
    })
    const server = createDaemonHttpApi(runtime, {
      mcpPackageService: {
        install: async (packageName) => (mcpPackages[packageName] = makeInstalled(packageName, 'npm')),
        uninstall: async (packageName) => { delete mcpPackages[packageName] },
        listInstalled: () => Object.values(mcpPackages),
      },
      mcpPythonPackageService: {
        install: async (packageName) => (pythonPackages[packageName] = makeInstalled(packageName, 'uvx')),
        uninstall: async (packageName) => { delete pythonPackages[packageName] },
        listInstalled: () => Object.values(pythonPackages),
      },
      adapterPackageService: {
        install: async (packageName) => (adapterPackages[packageName] = makeInstalled(packageName, 'npm')),
        uninstall: async (packageName) => { delete adapterPackages[packageName] },
        listInstalled: () => Object.values(adapterPackages),
      },
      sandboxPackageService: {
        install: async (name, version) => {
          const entry = { name, version: version ?? 'latest', installedAt: 123, size_mb: 1.2 }
          sandboxPackages[name] = entry
          return { name, version: entry.version, size_mb: entry.size_mb, already_installed: false }
        },
        uninstall: (name) => {
          const existed = !!sandboxPackages[name]
          delete sandboxPackages[name]
          return existed
        },
        checkMissing: packages => packages.filter(pkg => !sandboxPackages[pkg.name] || sandboxPackages[pkg.name].version !== pkg.version),
        getInstalledModules: () => Object.keys(sandboxPackages),
        getInstalledPackages: () => Object.values(sandboxPackages),
        getBasePath: () => '/tmp/sandbox-packages',
      },
    })
    servers.push(server)

    const mcpInstall = await server.inject({
      method: 'POST',
      url: '/admin/mcp/packages/npm',
      payload: { package: '@modelcontextprotocol/server-github' },
    })
    expect(mcpInstall.statusCode).toBe(200)
    const pyInstall = await server.inject({
      method: 'POST',
      url: '/admin/mcp/packages/python',
      payload: { package: 'mcp-server-time', version: '1.0.0' },
    })
    expect(pyInstall.statusCode).toBe(200)
    const mcpList = await server.inject({ method: 'GET', url: '/admin/mcp/packages' })
    expect(mcpList.json()).toEqual({
      packages: expect.arrayContaining([
        expect.objectContaining({ package: '@modelcontextprotocol/server-github', runtime: 'npm' }),
        expect.objectContaining({ package: 'mcp-server-time', runtime: 'uvx' }),
      ]),
    })

    const adapterInstall = await server.inject({
      method: 'POST',
      url: '/admin/adapters/packages',
      payload: { package: '@adf/adapter-test' },
    })
    expect(adapterInstall.statusCode).toBe(200)
    const adapterList = await server.inject({ method: 'GET', url: '/admin/adapters/packages' })
    expect(adapterList.json()).toEqual({
      packages: [expect.objectContaining({ package: '@adf/adapter-test' })],
    })

    const sandboxInstall = await server.inject({
      method: 'POST',
      url: '/admin/sandbox/packages',
      payload: { name: 'lodash', version: '4.17.21' },
    })
    expect(sandboxInstall.statusCode).toBe(200)
    const sandboxList = await server.inject({ method: 'GET', url: '/admin/sandbox/packages' })
    expect(sandboxList.json()).toEqual(expect.objectContaining({
      basePath: '/tmp/sandbox-packages',
      modules: ['lodash'],
      packages: [expect.objectContaining({ name: 'lodash', version: '4.17.21' })],
    }))
    const missing = await server.inject({
      method: 'POST',
      url: '/admin/sandbox/packages/check',
      payload: { packages: [{ name: 'lodash', version: '4.17.21' }, { name: 'dayjs', version: '1.0.0' }] },
    })
    expect(missing.json()).toEqual({ success: true, missing: [{ name: 'dayjs', version: '1.0.0' }] })

    const encodedMcp = encodeURIComponent('@modelcontextprotocol/server-github')
    const encodedAdapter = encodeURIComponent('@adf/adapter-test')
    await server.inject({ method: 'DELETE', url: `/admin/mcp/packages/npm?package=${encodedMcp}` })
    await server.inject({ method: 'DELETE', url: '/admin/mcp/packages/python?package=mcp-server-time' })
    await server.inject({ method: 'DELETE', url: `/admin/adapters/packages?package=${encodedAdapter}` })
    const sandboxDelete = await server.inject({ method: 'DELETE', url: '/admin/sandbox/packages?name=lodash' })
    expect(sandboxDelete.json()).toEqual({ success: true })
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/packages' })).json()).toEqual({ packages: [] })
  })

  it('exposes ChatGPT subscription auth status', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const status = await server.inject({ method: 'GET', url: '/auth/chatgpt/status' })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toEqual(expect.objectContaining({
      authenticated: expect.any(Boolean),
    }))
  })

  it('exposes Grok subscription auth status', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const status = await server.inject({ method: 'GET', url: '/auth/grok/status' })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toEqual(expect.objectContaining({
      authenticated: expect.any(Boolean),
    }))
  })

  describe('Claude subscription sign-in (delegated to Claude Code)', () => {
    afterEach(() => {
      claudeAuth.state.status = { authenticated: false, installed: true, version: '2.1.250' }
      claudeAuth.state.calls = []
      claudeAuth.state.finish = null
    })

    it('reports status, also under /runtime/auth', async () => {
      claudeAuth.state.status = { authenticated: true, installed: true, version: '2.1.250', email: 'user@example.test', plan: 'max' }
      const server = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }))
      servers.push(server)
      const status = await server.inject({ method: 'GET', url: '/auth/claude/status' })
      expect(status.statusCode).toBe(200)
      expect(status.json()).toEqual(claudeAuth.state.status)
      const auth = await server.inject({ method: 'GET', url: '/runtime/auth' })
      expect(auth.json().claude).toEqual(claudeAuth.state.status)
    })

    it('start answers the fallback URL; a code reaches Claude Code; completion recovers auth-errored loops', async () => {
      const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
      const recover = vi.spyOn(runtime, 'recoverAuthErroredAgents')
      const server = createDaemonHttpApi(runtime)
      servers.push(server)

      const start = await server.inject({ method: 'POST', url: '/auth/claude/start' })
      expect(start.statusCode).toBe(200)
      expect(start.json()).toEqual({ started: true, url: 'https://claude.ai/oauth/authorize?code=true&state=s' })

      const empty = await server.inject({ method: 'POST', url: '/auth/claude/code', payload: { code: ' ' } })
      expect(empty.statusCode).toBe(400)
      const code = await server.inject({ method: 'POST', url: '/auth/claude/code', payload: { code: 'abc#def' } })
      expect(code.statusCode).toBe(200)
      expect(claudeAuth.state.calls).toEqual(['start', 'code abc#def'])

      claudeAuth.state.finish?.()
      await vi.waitFor(() => expect(recover).toHaveBeenCalledWith('claude-subscription', 'Claude'))
    })

    it('start is 409 with the install URL when Claude Code is missing; code without a flow is 400', async () => {
      claudeAuth.state.status = { authenticated: false, installed: false, installUrl: 'https://code.claude.com/docs/en/setup' }
      const server = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }))
      servers.push(server)
      const start = await server.inject({ method: 'POST', url: '/auth/claude/start' })
      expect(start.statusCode).toBe(409)
      expect(start.json()).toMatchObject({ code: 'claude_code_not_installed', installUrl: 'https://code.claude.com/docs/en/setup' })
      expect(claudeAuth.state.calls).toEqual([])
      const code = await server.inject({ method: 'POST', url: '/auth/claude/code', payload: { code: 'abc' } })
      expect(code.statusCode).toBe(400)
      expect(code.json().error).toContain('No Claude sign-in')
    })

    it('cancels and signs out', async () => {
      const server = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }))
      servers.push(server)
      expect((await server.inject({ method: 'POST', url: '/auth/claude/cancel' })).json()).toEqual({ success: true })
      expect((await server.inject({ method: 'POST', url: '/auth/claude/logout' })).json()).toEqual({ success: true })
      expect(claudeAuth.state.calls).toEqual(['cancel', 'logout'])
    })

    it('lists the plan models for a claude-subscription provider and refuses it as a key provider', async () => {
      const data: Record<string, unknown> = { providers: [{ id: 'claude-sub', type: 'claude-subscription', name: 'Claude', baseUrl: '', apiKey: '' }] }
      const server = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }), {
        settingsStore: {
          filePath: '/tmp/adf-settings.json',
          get: key => data[key],
          set: (key, value) => { data[key] = value },
          getAll: () => ({ ...data }),
          update: values => { Object.assign(data, values) },
        },
      })
      servers.push(server)
      const models = await server.inject({ method: 'GET', url: '/runtime/models?provider=claude-sub' })
      const levels = { levels: ['low', 'medium', 'high', 'xhigh', 'max'] }
      expect(models.json()).toEqual({
        provider: 'claude-sub',
        models: ['claude-opus-5-5', 'claude-sonnet-5-5'],
        reasoning: { 'claude-opus-5-5': levels, 'claude-sonnet-5-5': levels },
      })
      const add = await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'claude-subscription', name: 'Claude', apiKey: 'x' } })
      expect(add.statusCode).toBe(400)
      expect(add.json().code).toBe('subscription_type')
    })
  })

  it('POST /agents/:id/chat with echoed names the sending client session as the echo origin, never marks the dispatch; a non-boolean is refused', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({ name: 'agent-1', provider: new MockLLMProvider() })
    const sendChat = vi.spyOn(runtime, 'sendChat').mockResolvedValue(undefined)
    const server = createDaemonHttpApi(runtime)
    servers.push(server)
    const bad = await server.inject({ method: 'POST', url: `/agents/${ref.id}/chat`, payload: { text: 'hi', echoed: 'yes' } })
    expect(bad.statusCode).toBe(400)
    const session = '0b6e1f2a-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
    const ok = await server.inject({ method: 'POST', url: `/agents/${ref.id}/chat`, headers: { 'x-adf-client-session': session }, payload: { text: 'hi', echoed: true } })
    expect(ok.statusCode).toBe(202)
    await vi.waitFor(() => expect(sendChat).toHaveBeenCalledTimes(1))
    expect(sendChat.mock.calls[0][3]).toMatchObject({ echoOrigin: session })
    // Without a session header there is nobody to spare the echo.
    await server.inject({ method: 'POST', url: `/agents/${ref.id}/chat`, payload: { text: 'plain', echoed: true } })
    await vi.waitFor(() => expect(sendChat).toHaveBeenCalledTimes(2))
    expect(sendChat.mock.calls[1][3]).not.toHaveProperty('echoOrigin')
  })

  it('exposes health, agent listing, and async chat acknowledgement', async () => {
    const provider = new MockLLMProvider({ tokensPerResponse: 120 })
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({ name: 'api-agent', provider })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const health = await server.inject({ method: 'GET', url: '/health' })
    expect(health.statusCode).toBe(200)
    expect(health.json()).toEqual({ ok: true, pid: process.pid })

    const list = await server.inject({ method: 'GET', url: '/agents' })
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ref.id, name: 'api-agent' }),
    ]))

    const chat = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/chat`,
      payload: { text: 'hello daemon' },
    })
    expect(chat.statusCode).toBe(202)
    expect(chat.json()).toEqual(expect.objectContaining({
      accepted: true,
      turnId: expect.stringMatching(/^turn_/),
    }))

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(provider.getCallCount()).toBeGreaterThan(0)

    const status = await server.inject({ method: 'GET', url: `/agents/${ref.id}/status` })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toEqual(expect.objectContaining({
      id: ref.id,
      name: 'api-agent',
      runtimeState: 'idle',
      loopCount: expect.any(Number),
    }))
    // Every status in one request, each as /agents/:id/status answers it.
    expect((await server.inject({ method: 'GET', url: '/agents?include=status' })).json()).toEqual([status.json()])
    expect((await server.inject({ method: 'GET', url: '/agents?include=config' })).statusCode).toBe(400)

    const loop = await server.inject({ method: 'GET', url: `/agents/${ref.id}/loop?limit=10` })
    expect(loop.statusCode).toBe(200)
    expect(loop.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      total: expect.any(Number),
      limit: 10,
      offset: expect.any(Number),
      entries: expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content_json: expect.arrayContaining([
            expect.objectContaining({ type: 'text', text: expect.stringContaining('hello daemon') }),
          ]),
        }),
        expect.objectContaining({ role: 'assistant' }),
      ]),
    }))

    const usage = await server.inject({ method: 'GET', url: `/agents/${ref.id}/usage` })
    expect(usage.statusCode).toBe(200)
    expect(usage.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      source: 'adf_loop',
      usageRows: expect.any(Number),
      totals: expect.objectContaining({ input: 120, output: 120, total: 240 }),
      byModel: expect.arrayContaining([
        expect.objectContaining({ model: 'mock-v1', input: 120, output: 120, total: 240 }),
      ]),
    }))
  })

  it('accepts a generic trigger dispatch into an agent loop', async () => {
    const provider = new MockLLMProvider({ tokensPerResponse: 120 })
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({ name: 'trigger-agent', provider })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const trigger = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/trigger`,
      payload: {
        type: 'chat',
        source: 'daemon-test',
        data: {
          message: {
            seq: Date.now(),
            role: 'user',
            content_json: [{ type: 'text', text: 'hello from generic trigger' }],
            created_at: Date.now(),
          },
        },
        target: { scope: 'agent' },
      },
    })
    expect(trigger.statusCode).toBe(202)
    expect(trigger.json()).toEqual(expect.objectContaining({
      accepted: true,
      turnId: expect.stringMatching(/^trigger_/),
    }))

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(provider.getCallCount()).toBeGreaterThan(0)

    const loop = await server.inject({ method: 'GET', url: `/agents/${ref.id}/loop?limit=10` })
    expect(loop.statusCode).toBe(200)
    expect(loop.json()).toEqual(expect.objectContaining({
      entries: expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content_json: expect.arrayContaining([
            expect.objectContaining({ type: 'text', text: 'hello from generic trigger' }),
          ]),
        }),
      ]),
    }))
  })

  it('refuses trigger dispatches that claim the owner voice', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({ name: 'privileged-trigger-agent', provider: new MockLLMProvider() })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const spoofed = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/trigger`,
      payload: {
        type: 'inbox',
        data: { message: { id: 'm1', from: 'someone', content: 'speak as the owner', source: 'user' } },
        target: { scope: 'agent' },
      },
    })
    expect(spoofed.statusCode).toBe(400)
    expect(spoofed.json().error).toContain('reserved for the owner')

    // Batch form is normalized through the same guard.
    const spoofedBatch = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/trigger`,
      payload: {
        events: [{ type: 'inbox', data: { message: { id: 'm2', from: 'someone', content: 'x', source: 'user' } } }],
        target: { scope: 'agent' },
      },
    })
    expect(spoofedBatch.statusCode).toBe(400)

    // Ordinary inbox injection still works.
    const allowed = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/trigger`,
      payload: {
        type: 'inbox',
        data: { message: { id: 'm3', from: 'someone', content: 'hello', source: 'api' } },
        target: { scope: 'agent' },
      },
    })
    expect(allowed.statusCode).toBe(202)
  })

  it('resets executor context state when the chat is cleared', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({ name: 'clear-chat-agent', provider: new MockLLMProvider() })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const resetSpy = vi.spyOn(AgentExecutor.prototype, 'resetContextState')
    try {
      const cleared = await server.inject({ method: 'DELETE', url: `/agents/${ref.id}/chat` })
      expect(cleared.statusCode).toBe(200)
      expect(resetSpy).toHaveBeenCalled()
    } finally {
      resetSpy.mockRestore()
    }
  })

  it('sets the agent display state', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({ name: 'state-agent', provider: new MockLLMProvider() })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const invalid = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/state`,
      payload: { state: 'banana' },
    })
    expect(invalid.statusCode).toBe(400)

    const set = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/state`,
      payload: { state: 'hibernate' },
    })
    expect(set.statusCode).toBe(200)
    expect(set.json()).toEqual(expect.objectContaining({ agentId: ref.id, success: true, state: 'hibernate' }))

    const triggers = await server.inject({ method: 'GET', url: `/agents/${ref.id}/triggers` })
    expect(triggers.json()).toEqual(expect.objectContaining({ displayState: 'hibernate' }))
  })

  it('exposes runtime token usage totals', async () => {
    const tokenUsage = getTokenUsageService()
    tokenUsage.clearAll()
    tokenUsage.recordUsage('mock-provider', 'mock-model', 10, 20)
    tokenUsage.recordUsage('mock-provider', 'mock-model', 5, 7)
    tokenUsage.recordUsage('other-provider', 'other-model', 3, 4)

    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const usage = await server.inject({ method: 'GET', url: '/runtime/usage' })
    expect(usage.statusCode).toBe(200)
    expect(usage.json()).toEqual(expect.objectContaining({
      source: 'token-usage-service',
      totals: { input: 18, output: 31, total: 49 },
      byProvider: expect.arrayContaining([
        expect.objectContaining({ provider: 'mock-provider', input: 15, output: 27, total: 42 }),
        expect.objectContaining({ provider: 'other-provider', input: 3, output: 4, total: 7 }),
      ]),
      byModel: expect.arrayContaining([
        expect.objectContaining({ provider: 'mock-provider', model: 'mock-model', input: 15, output: 27, total: 42, days: 1 }),
      ]),
    }))

    tokenUsage.clearAll()
  })

  it('counts tokens and reports model list errors through runtime utility endpoints', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({
      name: 'utility-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        model: { provider: 'openai', model_id: 'gpt-test' },
      },
    })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const count = await server.inject({
      method: 'POST',
      url: '/runtime/token-count',
      payload: { text: 'hello daemon', agentId: ref.id },
    })
    expect(count.statusCode).toBe(200)
    expect(count.json()).toEqual(expect.objectContaining({
      count: expect.any(Number),
      provider: 'openai',
      model: 'gpt-test',
    }))
    expect(count.json().count).toBeGreaterThan(0)

    const batch = await server.inject({
      method: 'POST',
      url: '/runtime/token-count/batch',
      payload: { texts: ['one', 'two'], provider: 'anthropic', model: 'claude-test' },
    })
    expect(batch.statusCode).toBe(200)
    expect(batch.json()).toEqual(expect.objectContaining({
      counts: [expect.any(Number), expect.any(Number)],
      provider: 'anthropic',
      model: 'claude-test',
    }))

    const missingModels = await server.inject({ method: 'GET', url: '/runtime/models?provider=missing' })
    expect(missingModels.statusCode).toBe(200)
    expect(missingModels.json()).toEqual(expect.objectContaining({
      provider: 'missing',
      models: [],
      error: expect.stringContaining('not found'),
    }))
  })

  it('exposes daemon and per-agent diagnostics', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-diagnostics-'))
    const filePath = join(dir, 'diagnostics-agent.adf')
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({
      filePath,
      name: 'diagnostics-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        mcp: {
          servers: [{
            name: 'github',
            transport: 'stdio',
            command: 'node',
            args: ['server.js'],
          }],
        },
        adapters: {
          telegram: {
            enabled: true,
            config: {},
          },
        },
        ws_connections: [{
          id: 'relay',
          url: 'ws://127.0.0.1:9999/ws',
          enabled: true,
        }],
        triggers: {
          on_inbox: {
            enabled: true,
            targets: [{ scope: 'agent' }],
          },
        },
      },
    })
    const server = createDaemonHttpApi(runtime, {
      wsService: {
        getConnections: () => [{
            connection_id: 'conn_1',
            remote_did: 'did:key:test',
            direction: 'outbound',
            connected_at: 123,
            last_message_at: 456,
          }],
      },
    })
    servers.push(server)

    const diagnostics = await server.inject({ method: 'GET', url: '/diagnostics' })
    expect(diagnostics.statusCode).toBe(200)
    expect(diagnostics.json()).toEqual(expect.objectContaining({
      daemon: expect.objectContaining({ pid: expect.any(Number), uptime: expect.any(Number) }),
      agents: expect.arrayContaining([
        expect.objectContaining({
          id: ref.id,
          ws: { configured: 1, active: 1 },
        }),
      ]),
    }))

    const adapters = await server.inject({ method: 'GET', url: `/agents/${ref.id}/adapters` })
    expect(adapters.statusCode).toBe(200)
    expect(adapters.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      configured: [expect.objectContaining({ type: 'telegram', enabled: true })],
    }))

    const mcp = await server.inject({ method: 'GET', url: `/agents/${ref.id}/mcp` })
    expect(mcp.statusCode).toBe(200)
    expect(mcp.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      configured: [expect.objectContaining({ name: 'github', command: 'node' })],
    }))

    const triggers = await server.inject({ method: 'GET', url: `/agents/${ref.id}/triggers` })
    expect(triggers.statusCode).toBe(200)
    expect(triggers.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      configured: expect.arrayContaining([
        expect.objectContaining({ type: 'on_inbox', enabled: true, targetCount: 1 }),
      ]),
    }))

    const ws = await server.inject({ method: 'GET', url: `/agents/${ref.id}/ws` })
    expect(ws.statusCode).toBe(200)
    expect(ws.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      configured: [expect.objectContaining({ id: 'relay', enabled: true })],
      active: [expect.objectContaining({ connection_id: 'conn_1', direction: 'outbound' })],
    }))
  })

  it('exposes daemon-level runtime diagnostics without secrets', async () => {
    const data: Record<string, unknown> = {
      providers: [{
        id: 'openai-main',
        type: 'openai',
        name: 'OpenAI Main',
        baseUrl: '',
        apiKey: 'sk-secret',
        defaultModel: 'gpt-test',
      }],
      mcpServers: [{
        id: 'github',
        name: 'github',
        type: 'npm',
        npmPackage: '@modelcontextprotocol/server-github',
        env: [{ key: 'GITHUB_TOKEN', value: 'gh-secret' }],
      }],
      adapters: [{
        id: 'telegram',
        type: 'telegram',
        env: [{ key: 'BOT_TOKEN', value: 'bot-secret' }],
      }],
      trackedDirectories: ['/tmp/agents'],
      meshEnabled: true,
      meshLan: false,
      meshPort: 7295,
      maxDirectoryScanDepth: 4,
      autoCompactThreshold: 123456,
    }
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({
      name: 'runtime-diag-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        handle: 'runtime-diag-agent',
        model: { provider: 'openai-main', model_id: 'gpt-test' },
        messaging: { receive: true, mode: 'proactive', network: 'devnet' },
        serving: { api: [{ method: 'GET', path: '/api/health', lambda: 'api/health.ts:onRequest' }] },
      },
    })
    const server = createDaemonHttpApi(runtime, {
      settingsStore: {
        filePath: '/tmp/adf-settings.json',
        get: key => data[key],
        getAll: () => ({ ...data }),
      },
      wsService: {
        getConnections: () => [{
          connection_id: 'ws_1',
          remote_did: 'did:key:test',
          direction: 'inbound',
          connected_at: 123,
          last_message_at: 456,
        }],
      },
      networkService: {
        getStatus: () => ({ meshEnabled: true, meshServerRunning: true }),
      },
    })
    servers.push(server)

    const providers = await server.inject({ method: 'GET', url: '/runtime/providers' })
    expect(providers.statusCode).toBe(200)
    expect(providers.json()).toEqual(expect.objectContaining({
      providers: [expect.objectContaining({ id: 'openai-main', hasApiKey: true })],
      agentUsage: [expect.objectContaining({
        agentId: ref.id,
        providerId: 'openai-main',
        source: 'app',
      })],
    }))
    expect(JSON.stringify(providers.json())).not.toContain('sk-secret')

    const mcp = await server.inject({ method: 'GET', url: '/runtime/mcp' })
    expect(mcp.statusCode).toBe(200)
    expect(mcp.json()).toEqual({
      servers: [expect.objectContaining({
        id: 'github',
        env: [{ key: 'GITHUB_TOKEN', hasValue: true }],
      })],
    })
    expect(JSON.stringify(mcp.json())).not.toContain('gh-secret')

    const adapters = await server.inject({ method: 'GET', url: '/runtime/adapters' })
    expect(adapters.statusCode).toBe(200)
    expect(adapters.json()).toEqual(expect.objectContaining({
      adapters: expect.arrayContaining([expect.objectContaining({
        id: 'telegram',
        type: 'telegram',
      }), expect.objectContaining({
        id: 'email',
        type: 'email',
      })]),
    }))
    // Adapter credentials are per agent (adf_identity); the deprecated
    // app-level env is neither read nor reported, so not even its key names show.
    const adapterJson = JSON.stringify(adapters.json())
    expect(adapterJson).not.toContain('bot-secret')
    expect(adapterJson).not.toContain('BOT_TOKEN')
    expect(adapterJson).not.toContain('credentialStorage')

    const network = await server.inject({ method: 'GET', url: '/runtime/network' })
    expect(network.statusCode).toBe(200)
    expect(network.json()).toEqual(expect.objectContaining({
      mesh: expect.objectContaining({
        enabledSetting: true,
        port: 7295,
        status: { meshEnabled: true, meshServerRunning: true },
      }),
      websocket: {
        activeConnections: 1,
        inboundConnections: 1,
        outboundConnections: 0,
      },
      agents: [expect.objectContaining({
        agentId: ref.id,
        handle: 'runtime-diag-agent',
        receive: true,
        servingRoutes: 1,
      })],
    }))

    const settings = await server.inject({ method: 'GET', url: '/runtime/settings' })
    expect(settings.statusCode).toBe(200)
    expect(settings.json()).toEqual(expect.objectContaining({
      filePath: '/tmp/adf-settings.json',
      trackedDirectories: ['/tmp/agents'],
      maxDirectoryScanDepth: 4,
      autoCompactThreshold: 123456,
      packageCounts: expect.objectContaining({ providers: 1, mcpServers: 1, adapters: 6 }),
    }))
  })

  it('stops by unloading and exposes abort as current-turn cancellation', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const stopRef = runtime.createAgent({
      name: 'stop-agent',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'stop-agent' },
    })
    const abortRef = runtime.createAgent({
      name: 'abort-agent',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'abort-agent' },
    })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const stopped = await server.inject({ method: 'POST', url: '/agents/stop-agent/stop' })
    expect(stopped.statusCode).toBe(200)
    expect(stopped.json()).toEqual({ success: true })
    expect(runtime.getAgent(stopRef.id)).toBeUndefined()

    const aborted = await server.inject({ method: 'POST', url: '/agents/abort-agent/abort' })
    expect(aborted.statusCode).toBe(200)
    expect(aborted.json()).toEqual({ success: true })
    expect(runtime.getAgent(abortRef.id)).toBeDefined()

    const unloaded = await server.inject({ method: 'POST', url: '/agents/abort-agent/unload' })
    expect(unloaded.statusCode).toBe(200)
    expect(unloaded.json()).toEqual({ success: true })
    expect(runtime.getAgent(abortRef.id)).toBeUndefined()
  })

  it('starts an unloaded tracked agent by handle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-start-tracked-'))
    const filePath = join(dir, 'agent-1.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'agent-1',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'agent-1', autostart: true },
    })
    const agentId = created.workspace.getAgentConfig().id
    created.dispose()

    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: {
        get: key => {
          if (key === 'reviewedAgents') return [agentId]
          if (key === 'trackedDirectories') return [dir]
          if (key === 'maxDirectoryScanDepth') return 0
          return undefined
        },
      },
      providerFactory: () => new MockLLMProvider({ tokensPerResponse: 120 }),
    })
    const loaded = await runtime.loadAgent(filePath)
    expect(runtime.getAgentStatus(loaded.id)).toMatchObject({ started: false })
    await runtime.unloadAgent(loaded.id)
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const restarted = await server.inject({ method: 'POST', url: '/agents/agent-1/start' })

    expect(restarted.statusCode).toBe(200)
    expect(restarted.json()).toEqual(expect.objectContaining({
      success: true,
      loaded: true,
      startupTriggered: true,
      agent: expect.objectContaining({ id: agentId, handle: 'agent-1', started: true }),
    }))
  })

  it('exposes and resolves agent tasks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-tasks-'))
    const filePath = join(dir, 'task-agent.adf')
    const seeded = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'task-agent',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'task-agent' },
    })
    // Left in `pending`: load-time orphan reconciliation only sweeps `running`
    // and executor-managed `pending_approval`, so this one stays resolvable.
    seeded.workspace.insertTask('task_pending', 'fs_write', JSON.stringify({ path: 'x.md', content: 'hello' }), 'hil:test', true, true)
    // Crash leftovers: swept to terminal statuses when the agent loads.
    seeded.workspace.insertTask('task_orphan_hil', 'fs_write', JSON.stringify({ path: 'y.md', content: 'hi' }), 'hil:test', false, true)
    seeded.workspace.updateTaskStatus('task_orphan_hil', 'pending_approval')
    seeded.workspace.insertTask('task_orphan_running', 'fs_write', JSON.stringify({ path: 'z.md', content: 'hi' }), 'hil:test', false, true)
    seeded.workspace.updateTaskStatus('task_orphan_running', 'running')
    seeded.dispose()

    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      enforceReviewGate: false,
      providerFactory: () => new MockLLMProvider(),
    })
    const ref = await runtime.loadAgent(filePath)
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const tasks = await server.inject({ method: 'GET', url: '/agents/task-agent/tasks?status=pending' })
    expect(tasks.statusCode).toBe(200)
    expect(tasks.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      tasks: [expect.objectContaining({
        id: 'task_pending',
        status: 'pending',
        tool: 'fs_write',
        requires_authorization: true,
      })],
    }))

    const task = await server.inject({ method: 'GET', url: '/agents/task-agent/tasks/task_pending' })
    expect(task.statusCode).toBe(200)
    expect(task.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      task: expect.objectContaining({ id: 'task_pending' }),
    }))

    const denied = await server.inject({
      method: 'POST',
      url: '/agents/task-agent/tasks/task_pending/resolve',
      payload: { action: 'deny', reason: 'not now' },
    })
    expect(denied.statusCode).toBe(200)
    expect(denied.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      taskId: 'task_pending',
      resolution: expect.objectContaining({ status: 'denied' }),
      task: expect.objectContaining({ status: 'denied', error: 'not now' }),
    }))

    // Reconciled (orphaned) tasks read back under their terminal status and are
    // no longer resolvable.
    const orphanHil = await server.inject({ method: 'GET', url: '/agents/task-agent/tasks/task_orphan_hil' })
    expect(orphanHil.json()).toEqual(expect.objectContaining({
      task: expect.objectContaining({ id: 'task_orphan_hil', status: 'cancelled' }),
    }))

    const cancelled = await server.inject({ method: 'GET', url: '/agents/task-agent/tasks?status=cancelled' })
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json().tasks).toEqual([expect.objectContaining({ id: 'task_orphan_hil' })])

    const failed = await server.inject({ method: 'GET', url: '/agents/task-agent/tasks?status=failed' })
    expect(failed.json().tasks).toEqual([expect.objectContaining({ id: 'task_orphan_running' })])

    const lateResolve = await server.inject({
      method: 'POST',
      url: '/agents/task-agent/tasks/task_orphan_hil/resolve',
      payload: { action: 'approve' },
    })
    expect(lateResolve.statusCode).toBe(409)

    const missingResolve = await server.inject({
      method: 'POST',
      url: '/agents/task-agent/tasks/task_nope/resolve',
      payload: { action: 'approve' },
    })
    expect(missingResolve.statusCode).toBe(404)
  })

  it('exposes read-only persistent resources by id or handle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-resources-'))
    const filePath = join(dir, 'resource-agent.adf')
    const seeded = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'resource-agent',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'resource-agent' },
    })
    seeded.workspace.writeFile('notes.md', 'hello from resource endpoint')
    seeded.workspace.writeFileBuffer('image.bin', Buffer.from([0, 1, 2, 3]), 'application/octet-stream')
    seeded.workspace.addToInbox({
      from: 'telegram:user',
      content: 'hello inbox',
      received_at: Date.now(),
      status: 'unread',
      source: 'telegram',
      original_message: '{"update_id":1}',
    })
    seeded.workspace.addToInbox({
      from: 'telegram:user',
      content: 'already read',
      received_at: Date.now(),
      status: 'read',
    })
    seeded.workspace.appendToLoop('user', [{ type: 'text', text: 'older' }], 'old', { input: 50, output: 5 })
    const keptSeq = seeded.workspace.appendToLoop('assistant', [{ type: 'text', text: 'recent' }], 'recent', { input: 10, output: 2, cache_read: 3 })
    await seeded.workspace.compactLoop([keptSeq], { content: [{ type: 'text', text: 'summary' }], model: 'summary', tokens: { input: 8, output: 4 } })
    const legacySeq = seeded.workspace.appendToLoop('assistant', [{ type: 'text', text: 'legacy' }], 'legacy')
    seeded.workspace.getDatabase().executeSQL('UPDATE adf_loop SET tokens = ? WHERE seq = ?', ['123', legacySeq])
    seeded.workspace.forLoop('critic').appendToLoop('assistant', [{ type: 'text', text: 'other loop' }], 'other', { input: 100, output: 10 })
    seeded.workspace.addToOutbox({
      from: 'resource-agent',
      to: 'telegram:user',
      content: 'hello outbox',
      created_at: Date.now(),
      status: 'pending',
    })
    seeded.workspace.addTimer({ mode: 'once', at: Date.now() + 60_000 }, Date.now() + 60_000, 'wake up')
    seeded.workspace.setIdentity('telegram:bot_token', 'secret-token')
    const agentId = seeded.workspace.getAgentConfig().id
    seeded.dispose()

    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      enforceReviewGate: false,
      providerFactory: () => new MockLLMProvider(),
    })
    const ref = await runtime.loadAgent(filePath)
    expect(ref.id).toBe(agentId)

    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const config = await server.inject({ method: 'GET', url: '/agents/resource-agent/config' })
    expect(config.statusCode).toBe(200)
    expect(config.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      config: expect.objectContaining({ name: 'resource-agent', handle: 'resource-agent' }),
    }))

    const files = await server.inject({ method: 'GET', url: '/agents/resource-agent/files' })
    expect(files.statusCode).toBe(200)
    expect(files.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      files: expect.arrayContaining([
        expect.objectContaining({ path: 'notes.md' }),
        expect.objectContaining({ path: 'image.bin' }),
      ]),
    }))

    const textFile = await server.inject({
      method: 'GET',
      url: '/agents/resource-agent/files/content?path=notes.md',
    })
    expect(textFile.statusCode).toBe(200)
    expect(textFile.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      path: 'notes.md',
      encoding: 'utf-8',
      content: 'hello from resource endpoint',
    }))

    const binaryFile = await server.inject({
      method: 'GET',
      url: '/agents/resource-agent/files/content?path=image.bin',
    })
    expect(binaryFile.statusCode).toBe(200)
    expect(binaryFile.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      path: 'image.bin',
      encoding: 'base64',
      content_base64: Buffer.from([0, 1, 2, 3]).toString('base64'),
    }))

    const inbox = await server.inject({ method: 'GET', url: '/agents/resource-agent/inbox?status=unread' })
    expect(inbox.statusCode).toBe(200)
    expect(inbox.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      messages: [expect.objectContaining({ content: 'hello inbox', source: 'telegram' })],
    }))
    const unreadCount = await server.inject({ method: 'GET', url: '/agents/resource-agent/inbox?status=unread&countOnly=1' })
    expect(unreadCount.statusCode).toBe(200)
    expect(unreadCount.json()).toEqual({ agentId: ref.id, count: 1, counts: { unread: 1, read: 1, archived: 0 } })
    const inboxCount = await server.inject({ method: 'GET', url: '/agents/resource-agent/inbox?countOnly=true' })
    expect(inboxCount.json()).toEqual({ agentId: ref.id, count: 2, counts: { unread: 1, read: 1, archived: 0 } })
    expect((await server.inject({ method: 'GET', url: '/agents/resource-agent/inbox?countOnly=yes' })).statusCode).toBe(400)
    // A page without the raw platform payloads; one message reads it.
    const page = (await server.inject({ method: 'GET', url: '/agents/resource-agent/inbox?limit=1&includeOriginal=0' })).json() as { messages: Array<Record<string, unknown>> }
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0]).not.toHaveProperty('original_message')
    const unreadId = (inbox.json() as { messages: Array<{ id: string }> }).messages[0].id
    expect((inbox.json() as { messages: Array<Record<string, unknown>> }).messages[0].original_message).toBe('{"update_id":1}')
    const one = await server.inject({ method: 'GET', url: `/agents/resource-agent/inbox/${unreadId}` })
    expect(one.json()).toEqual({ agentId: ref.id, message: expect.objectContaining({ id: unreadId, original_message: '{"update_id":1}' }) })
    expect((await server.inject({ method: 'GET', url: '/agents/resource-agent/inbox/missing' })).statusCode).toBe(404)
    for (const query of ['limit=0', 'limit=x', 'includeOriginal=no']) {
      expect((await server.inject({ method: 'GET', url: `/agents/resource-agent/inbox?${query}` })).statusCode).toBe(400)
    }

    const fullHistory = vi.spyOn(runtime.getAgentWorkspace(ref.id)!.workspace, 'getLoop')
    const persistedUsage = await server.inject({ method: 'GET', url: '/agents/resource-agent/usage' })
    expect(persistedUsage.statusCode).toBe(200)
    expect(fullHistory).not.toHaveBeenCalled()
    expect(persistedUsage.json()).toMatchObject({
      loopRows: 3, usageRows: 2,
      totals: { input: 18, output: 6, cacheRead: 3, cacheWrite: 0, total: 24 },
      byModel: [
        { model: 'summary', rows: 1, total: 12 },
        { model: 'recent', rows: 1, total: 12 },
      ],
    })
    fullHistory.mockRestore()

    const outbox = await server.inject({ method: 'GET', url: '/agents/resource-agent/outbox?status=pending' })
    expect(outbox.statusCode).toBe(200)
    expect(outbox.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      messages: [expect.objectContaining({ content: 'hello outbox' })],
    }))

    const timers = await server.inject({ method: 'GET', url: '/agents/resource-agent/timers' })
    expect(timers.statusCode).toBe(200)
    expect(timers.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      timers: [expect.objectContaining({ payload: 'wake up' })],
    }))

    const identities = await server.inject({ method: 'GET', url: '/agents/resource-agent/identities' })
    expect(identities.statusCode).toBe(200)
    // The agent's own signing keys (mandatory at creation, D1) are listed
    // alongside the stored credential — match by content, not position.
    expect(identities.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      identities: expect.arrayContaining([
        expect.objectContaining({ purpose: 'telegram:bot_token', encrypted: false }),
      ]),
    }))
    expect(JSON.stringify(identities.json())).not.toContain('secret-token')
  })

  it('pages lightweight inbox and outbox previews, searches full bodies and reads one sent message', async () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'adf-mail-pages-')), 'mail.adf')
    const seeded = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'mail', provider: new MockLLMProvider() })
    const content = 'x'.repeat(500) + 'héllo%_'
    const incoming: string[] = []
    const outgoing: string[] = []
    for (let i = 0; i < 3; i++) {
      const common = { from: 'sender', to: 'recipient', content: i ? `body ${i}` : content, original_message: 'raw' }
      incoming.push(seeded.workspace.addToInbox({
        ...common, received_at: 100, status: i === 1 ? 'read' : 'unread', sender_alias: 'alias',
        source_context: { chat: 1 }, meta: { message_verified: true },
      }))
      outgoing.push(seeded.workspace.addToOutbox({
        ...common, created_at: 100, status: i === 1 ? 'failed' : 'sent', recipient_alias: 'alias', meta: { large: true },
      }))
    }
    seeded.dispose()
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false, providerFactory: () => new MockLLMProvider() })
    const ref = await runtime.loadAgent(filePath)
    const server = createDaemonHttpApi(runtime)
    servers.push(server)
    const get = (path: string) => server.inject({ method: 'GET', url: `/agents/${ref.id}/${path}` })
    expect((await get('outbox?countOnly=1')).json()).toEqual({ agentId: ref.id, count: 3 })
    expect((await get('outbox?status=sent&countOnly=true')).json()).toEqual({ agentId: ref.id, count: 2 })
    for (const [box, ids] of [['inbox', incoming], ['outbox', [...outgoing].reverse()]] as const) {
      const list = `${box}?preview=1&limit=2`
      const first = (await get(list)).json()
      expect(first).toMatchObject({ hasMore: true, messages: [{ id: ids[0] }, { id: ids[1] }] })
      expect((await get(list + '&offset=2')).json()).toMatchObject({ hasMore: false, messages: [{ id: ids[2] }] })
      expect((await get(list + '&search=ALIAS&offset=1')).json()).toMatchObject({ messages: [{ id: ids[1] }, { id: ids[2] }] })
      const hit = (await get(list + '&search=' + encodeURIComponent('HÉLLO%_'))).json()
      expect(hit).toMatchObject({ hasMore: false, messages: [{ content: 'x'.repeat(240) }] })
      expect(hit.messages[0]).not.toHaveProperty('original_message')
      expect(hit.messages[0]).not.toHaveProperty('source_context')
      if (box === 'inbox') expect(hit.messages[0].meta.message_verified).toBe(true)
      else expect(hit.messages[0]).not.toHaveProperty('meta')
      for (const invalid of ['offset=-1', 'offset=abc', 'limit=0', 'preview=yes', 'preview=1', 'countOnly=x']) {
        expect((await get(`${box}?${invalid}`)).statusCode).toBe(400)
      }
    }
    expect((await get('inbox?status=unread&limit=1&offset=1')).json()).toMatchObject({ messages: [{ id: incoming[2] }] })
    expect((await get(`outbox?messageId=${outgoing[0]}`)).json()).toMatchObject({
      messages: [{ id: outgoing[0], content, original_message: 'raw' }],
    })
    expect((await get('outbox?messageId=missing')).json()).toMatchObject({ messages: [] })
  })

  it('mutates persistent ADF resources through daemon endpoints', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-crud-'))
    const filePath = join(dir, 'crud-agent.adf')
    const seeded = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'crud-agent',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'crud-agent' },
    })
    seeded.workspace.insertLog('info', 'test', 'seed', null, 'before clear')
    seeded.workspace.executeSQL('CREATE TABLE local_items (id INTEGER PRIMARY KEY, name TEXT)')
    seeded.workspace.executeSQL('INSERT INTO local_items (name) VALUES (?)', ['one'])
    seeded.dispose()

    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      enforceReviewGate: false,
      providerFactory: () => new MockLLMProvider(),
    })
    const ref = await runtime.loadAgent(filePath)
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const document = await server.inject({
      method: 'PUT',
      url: '/agents/crud-agent/document',
      payload: { content: '# Updated document' },
    })
    expect(document.statusCode).toBe(200)
    expect(document.json()).toEqual(expect.objectContaining({ agentId: ref.id, success: true }))
    const documentRead = await server.inject({ method: 'GET', url: '/agents/crud-agent/document' })
    expect(documentRead.json()).toEqual(expect.objectContaining({ content: '# Updated document' }))

    const mind = await server.inject({
      method: 'PUT',
      url: '/agents/crud-agent/mind',
      payload: { content: 'new memory' },
    })
    expect(mind.statusCode).toBe(200)
    const mindRead = await server.inject({ method: 'GET', url: '/agents/crud-agent/mind' })
    expect(mindRead.json()).toEqual(expect.objectContaining({ content: 'new memory' }))

    const config = await server.inject({
      method: 'PUT',
      url: '/agents/crud-agent/config',
      payload: { ...ref.config, description: 'updated by daemon crud test' },
    })
    expect(config.statusCode).toBe(200)
    expect(config.json()).toEqual(expect.objectContaining({
      agentId: ref.id,
      success: true,
      config: expect.objectContaining({ description: 'updated by daemon crud test' }),
    }))

    const fileWrite = await server.inject({
      method: 'PUT',
      url: '/agents/crud-agent/files/content?path=notes.md',
      payload: { content: 'daemon note', protection: 'none' },
    })
    expect(fileWrite.statusCode).toBe(200)
    const fileRead = await server.inject({ method: 'GET', url: '/agents/crud-agent/files/content?path=notes.md' })
    expect(fileRead.json()).toEqual(expect.objectContaining({ content: 'daemon note' }))

    const renamed = await server.inject({
      method: 'POST',
      url: '/agents/crud-agent/files/rename',
      payload: { oldPath: 'notes.md', newPath: 'renamed.md' },
    })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json()).toEqual(expect.objectContaining({ success: true }))
    const protection = await server.inject({
      method: 'PATCH',
      url: '/agents/crud-agent/files/protection',
      payload: { path: 'renamed.md', protection: 'read_only' },
    })
    expect(protection.statusCode).toBe(200)
    const authorized = await server.inject({
      method: 'PATCH',
      url: '/agents/crud-agent/files/authorized',
      payload: { path: 'renamed.md', authorized: true },
    })
    expect(authorized.statusCode).toBe(200)
    const renamedRead = await server.inject({ method: 'GET', url: '/agents/crud-agent/files/content?path=renamed.md' })
    expect(renamedRead.json()).toEqual(expect.objectContaining({ protection: 'read_only', authorized: true }))

    const meta = await server.inject({
      method: 'PUT',
      url: '/agents/crud-agent/meta/test-key',
      payload: { value: 'test-value', protection: 'none' },
    })
    expect(meta.statusCode).toBe(200)
    const metaList = await server.inject({ method: 'GET', url: '/agents/crud-agent/meta' })
    expect(metaList.json()).toEqual(expect.objectContaining({
      entries: expect.arrayContaining([expect.objectContaining({ key: 'test-key', value: 'test-value' })]),
    }))

    const timer = await server.inject({
      method: 'POST',
      url: '/agents/crud-agent/timers',
      payload: { mode: 'once_delay', delay_ms: 60_000, scope: ['agent'], payload: 'wake' },
    })
    expect(timer.statusCode).toBe(200)
    expect(timer.json()).toEqual(expect.objectContaining({ success: true, id: expect.any(Number) }))
    const timerId = timer.json().id as number
    const timerUpdate = await server.inject({
      method: 'PUT',
      url: `/agents/crud-agent/timers/${timerId}`,
      payload: { mode: 'once_delay', delay_ms: 120_000, scope: ['agent'], payload: 'wake later' },
    })
    expect(timerUpdate.statusCode).toBe(200)
    const timerDelete = await server.inject({ method: 'DELETE', url: `/agents/crud-agent/timers/${timerId}` })
    expect(timerDelete.statusCode).toBe(200)

    const table = await server.inject({ method: 'GET', url: '/agents/crud-agent/tables/local_items' })
    expect(table.statusCode).toBe(200)
    expect(table.json()).toEqual(expect.objectContaining({
      rows: [expect.objectContaining({ name: 'one' })],
    }))

    const logsAfter = await server.inject({ method: 'GET', url: '/agents/crud-agent/logs/after?afterId=0' })
    expect(logsAfter.statusCode).toBe(200)
    expect(logsAfter.json()).toEqual(expect.objectContaining({
      logs: expect.arrayContaining([expect.objectContaining({ message: 'before clear' })]),
    }))
    const logsClear = await server.inject({ method: 'DELETE', url: '/agents/crud-agent/logs' })
    expect(logsClear.statusCode).toBe(200)
  })

  it('manages identity and agent-scoped credentials through daemon endpoints', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({
      name: 'credential-agent',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'credential-agent' },
    })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const purpose = encodeURIComponent('test:secret')
    const identitySet = await server.inject({
      method: 'PUT',
      url: `/agents/${ref.id}/identity/${purpose}`,
      payload: { value: 'identity-secret' },
    })
    expect(identitySet.statusCode).toBe(200)
    const identityGet = await server.inject({ method: 'GET', url: `/agents/${ref.id}/identity/${purpose}` })
    // Metadata only: the value never leaves the daemon.
    expect(identityGet.json()).toEqual({
      agentId: ref.id,
      purpose: 'test:secret',
      present: true,
      storage: 'plain',
      sealed: false,
      locked: false,
      length: 'identity-secret'.length,
      code_access: false,
    })
    expect(identityGet.body).not.toContain('identity-secret')

    const codeAccess = await server.inject({
      method: 'PATCH',
      url: `/agents/${ref.id}/identity/${purpose}/code-access`,
      payload: { codeAccess: true },
    })
    expect(codeAccess.statusCode).toBe(200)
    const identityEntries = await server.inject({ method: 'GET', url: `/agents/${ref.id}/identity/entries` })
    expect(identityEntries.json()).toEqual(expect.objectContaining({
      identities: expect.arrayContaining([
        expect.objectContaining({ purpose: 'test:secret', encrypted: false, code_access: true }),
      ]),
    }))

    // Whole-file password CREATION is deprecated — the routes fail plainly
    // and the file stays password-free. (Unlock/remove for existing legacy
    // files remain supported.)
    const passwordSet = await server.inject({
      method: 'PUT',
      url: `/agents/${ref.id}/identity/password`,
      payload: { password: 'pw-test' },
    })
    expect(passwordSet.statusCode).toBe(400)
    expect(passwordSet.json().code).toBe('not_supported')
    expect(passwordSet.json().error).toMatch(/no longer supported/)
    const passwordChange = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/identity/password/change`,
      payload: { newPassword: 'pw-test-2' },
    })
    expect(passwordChange.statusCode).toBe(400)
    expect(passwordChange.json().error).toMatch(/no longer supported/)
    const passwordStatus = await server.inject({ method: 'GET', url: `/agents/${ref.id}/identity/password` })
    expect(passwordStatus.json()).toEqual(expect.objectContaining({
      needsPassword: false,
    }))

    const providerCredential = await server.inject({
      method: 'PUT',
      url: `/agents/${ref.id}/providers/openai-main/credential`,
      payload: { value: 'sk-test' },
    })
    expect(providerCredential.statusCode).toBe(200)
    const providerAttach = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/providers`,
      payload: {
        provider: {
          id: 'openai-main',
          type: 'openai',
          name: 'OpenAI Main',
          baseUrl: '',
          defaultModel: 'gpt-test',
        },
      },
    })
    expect(providerAttach.statusCode).toBe(200)
    const providerCredentials = await server.inject({ method: 'GET', url: `/agents/${ref.id}/providers/openai-main/credentials` })
    expect(providerCredentials.json()).toEqual(expect.objectContaining({
      credentials: { apiKey: expect.objectContaining({ purpose: 'provider:openai-main:apiKey', present: true, length: 7 }) },
      providerConfig: expect.objectContaining({ defaultModel: 'gpt-test' }),
    }))
    expect(providerCredentials.body).not.toContain('sk-test')

    const mcpPackage = '@modelcontextprotocol/server-github'
    const mcpCredential = await server.inject({
      method: 'PUT',
      url: `/agents/${ref.id}/mcp/credentials`,
      payload: { serverName: 'github', envKey: 'GITHUB_TOKEN', value: 'gh-secret' },
    })
    expect(mcpCredential.statusCode).toBe(200)
    const mcpAttach = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/mcp/servers`,
      payload: {
        server: {
          name: 'github',
          transport: 'stdio',
          source: `npm:${mcpPackage}`,
          npm_package: mcpPackage,
          env_keys: ['GITHUB_TOKEN'],
        },
      },
    })
    expect(mcpAttach.statusCode).toBe(200)
    const mcpCredentials = await server.inject({
      method: 'GET',
      url: `/agents/${ref.id}/mcp/credentials?serverName=github`,
    })
    expect(mcpCredentials.json()).toEqual(expect.objectContaining({
      credentials: { GITHUB_TOKEN: expect.objectContaining({ present: true, storage: 'plain', length: 9 }) },
    }))
    expect(mcpCredentials.body).not.toContain('gh-secret')

    const adapterCredential = await server.inject({
      method: 'PUT',
      url: `/agents/${ref.id}/adapters/credentials`,
      payload: { adapterType: 'telegram', envKey: 'BOT_TOKEN', value: 'bot-secret' },
    })
    expect(adapterCredential.statusCode).toBe(200)
    const adapterAttach = await server.inject({
      method: 'POST',
      url: `/agents/${ref.id}/adapters`,
      payload: { adapterType: 'telegram', config: { enabled: true } },
    })
    expect(adapterAttach.statusCode).toBe(200)
    const adapterCredentials = await server.inject({
      method: 'GET',
      url: `/agents/${ref.id}/adapters/credentials?adapterType=telegram`,
    })
    expect(adapterCredentials.json()).toEqual(expect.objectContaining({
      credentials: { BOT_TOKEN: expect.objectContaining({ present: true, locked: false, length: 10 }) },
    }))
    expect(adapterCredentials.body).not.toContain('bot-secret')

    const config = await server.inject({ method: 'GET', url: `/agents/${ref.id}/config` })
    expect(config.json()).toEqual(expect.objectContaining({
      config: expect.objectContaining({
        providers: [expect.objectContaining({ id: 'openai-main' })],
        mcp: expect.objectContaining({
          servers: [expect.objectContaining({ name: 'github' })],
        }),
        adapters: expect.objectContaining({
          telegram: expect.objectContaining({ enabled: true }),
        }),
      }),
    }))

    const adapterDetach = await server.inject({ method: 'DELETE', url: `/agents/${ref.id}/adapters/telegram` })
    expect(adapterDetach.statusCode).toBe(200)
    expect(adapterDetach.json()).toEqual(expect.objectContaining({ deletedCredentials: 1 }))
    const mcpDetach = await server.inject({
      method: 'DELETE',
      url: `/agents/${ref.id}/mcp/servers/github`,
    })
    expect(mcpDetach.statusCode).toBe(200)
    expect(mcpDetach.json()).toEqual(expect.objectContaining({ deletedCredentials: 1 }))
    const providerDetach = await server.inject({ method: 'DELETE', url: `/agents/${ref.id}/providers/openai-main` })
    expect(providerDetach.statusCode).toBe(200)
    expect(providerDetach.json()).toEqual(expect.objectContaining({ deletedCredentials: 1 }))
  })

  it('loads only a reviewed file unless the caller says otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-load-'))
    const filePath = join(dir, 'unreviewed.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'unreviewed',
      provider: new MockLLMProvider(),
    })
    const agentId = created.workspace.getAgentConfig().id
    created.dispose()

    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: { get: () => [] },
      providerFactory: () => new MockLLMProvider(),
    })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const directLoad = await server.inject({
      method: 'POST',
      url: '/agents/load',
      payload: { filePath, requireReview: false },
    })
    expect(directLoad.statusCode).toBe(200)
    expect(directLoad.json()).toEqual(expect.objectContaining({ id: agentId }))

    await runtime.unloadAgent(agentId)

    const strictLoad = await server.inject({
      method: 'POST',
      url: '/agents/load',
      payload: { filePath },
    })

    expect(strictLoad.statusCode).toBe(403)
    expect(strictLoad.json()).toEqual(expect.objectContaining({
      code: 'AGENT_REVIEW_REQUIRED',
      agentId,
    }))
  })

  it('returns review info and can accept review through the API', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-review-'))
    const filePath = join(dir, 'review-me.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'review-me',
      provider: new MockLLMProvider(),
    })
    const agentId = created.workspace.getAgentConfig().id
    created.workspace.setMeta('adf_owner_did', 'did:key:owner-1')
    created.dispose()

    const settings = {
      reviewedAgents: [] as string[],
      get(key: string): unknown {
        return key === 'ownerDid' ? 'did:key:owner-1' : key === 'reviewedAgents' ? this.reviewedAgents : undefined
      },
      set(key: string, value: unknown): void {
        if (key === 'reviewedAgents') this.reviewedAgents = value as string[]
      },
    }
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings,
      providerFactory: () => new MockLLMProvider(),
    })
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    const before = await server.inject({
      method: 'GET',
      url: `/agents/review?filePath=${encodeURIComponent(filePath)}`,
    })
    expect(before.statusCode).toBe(200)
    expect(before.json()).toEqual(expect.objectContaining({
      agentId,
      reviewed: false,
      summary: expect.objectContaining({ name: 'review-me' }),
    }))

    const accepted = await server.inject({
      method: 'POST',
      url: '/agents/review/accept',
      payload: { filePath, digest: before.json().summary.digest },
    })
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json()).toEqual(expect.objectContaining({ agentId, reviewed: true }))

    const strictLoad = await server.inject({
      method: 'POST',
      url: '/agents/load',
      payload: { filePath, requireReview: true },
    })
    expect(strictLoad.statusCode).toBe(200)
    expect(strictLoad.json()).toEqual(expect.objectContaining({ id: agentId }))
  })

  it('reports the review owner scenario against this install\'s identity', async () => {
    // summary.identity used to be the bare owner DID string, so the TUI's
    // `identity.scenario` was always undefined and every agent read as
    // "no owner (unclaimed)" — including ones owned by someone else.
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-review-identity-'))
    const filePath = join(dir, 'owned.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'owned', provider: new MockLLMProvider() })
    const agentDid = created.workspace.getDid() ?? created.workspace.generateIdentityKeys(null).did
    created.workspace.setMeta('adf_owner_did', 'did:key:z6MkOwner')
    created.workspace.setMeta('adf_runtime_did', 'did:key:z6MkRuntime')
    created.dispose()

    const identityOf = (ownerDid: string) => ({
      getOwnerDid: () => ownerDid,
      getRuntimeDid: () => 'did:key:z6MkRuntime',
      hasOwnerKey: () => false,
    })
    const reviewVia = async (opts: { identity?: ReturnType<typeof identityOf>; settings?: ConstructorParameters<typeof RuntimeService>[0]['settings'] }) => {
      const server = createDaemonHttpApi(
        new RuntimeService({ networks: new AgentNetworks(), providerFactory: () => new MockLLMProvider(), settings: opts.settings }),
        opts.identity ? { identity: { isReady: () => true, service: opts.identity } as never } : {},
      )
      servers.push(server)
      const res = await server.inject({ method: 'GET', url: `/agents/review?filePath=${encodeURIComponent(filePath)}` })
      expect(res.statusCode).toBe(200)
      return res.json().summary.identity
    }

    expect(await reviewVia({ identity: identityOf('did:key:z6MkOwner') })).toEqual(expect.objectContaining({
      agentDid,
      fileOwnerDid: 'did:key:z6MkOwner',
      ownerIsYou: true,
      scenario: 'mine',
      needsClaim: false,
    }))
    expect(await reviewVia({ identity: identityOf('did:key:z6MkSomeoneElse') })).toEqual(expect.objectContaining({
      ownerIsYou: false,
      scenario: 'foreign',
      needsClaim: true,
    }))
    // No identity service: settings' DIDs stand in.
    const settings = { get: (key: string) => ({ ownerDid: 'did:key:z6MkOwner', runtimeDid: 'did:key:z6MkRuntime' } as Record<string, unknown>)[key] }
    expect(await reviewVia({ settings })).toEqual(expect.objectContaining({ ownerIsYou: true, scenario: 'mine' }))
  })

  it('reports the umbilical replay window as unavailable when the agent has not opted in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-umbilical-off-'))
    const filePath = join(dir, 'agent-1.adf')
    const seeded = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'agent-1',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'agent-1' },
    })
    seeded.dispose()

    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false, providerFactory: () => new MockLLMProvider() })
    await runtime.loadAgent(filePath)
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    // 200, not an error — clients probe this endpoint to decide whether to tail.
    const response = await server.inject({ method: 'GET', url: '/agents/agent-1/umbilical/events' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(expect.objectContaining({
      events: [],
      last_seq: null,
      log_enabled: false,
    }))
  })

  it('serves umbilical catch-up events from since_seq out of the replay window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-api-umbilical-'))
    const filePath = join(dir, 'agent-1.adf')
    const seeded = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'agent-1',
      provider: new MockLLMProvider(),
      createOptions: { handle: 'agent-1' },
    })
    seeded.workspace.setAgentConfig({
      ...seeded.workspace.getAgentConfig(),
      umbilical: { log: { enabled: true } },
    })
    seeded.dispose()

    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false, providerFactory: () => new MockLLMProvider() })
    const ref = await runtime.loadAgent(filePath)
    const server = createDaemonHttpApi(runtime)
    servers.push(server)

    // Stand in for the live agent's window: the buffer is created and registered
    // by the umbilical lifecycle resource, which this headless load path does
    // not wire. The endpoint reaches it through the same per-agent registry.
    const buffer = createUmbilicalReplayBuffer({ agentId: ref.id, config: { log: { enabled: true } } })!
    buffer.record({ seq: 10, event_type: 'agent.loaded', timestamp: 1_700_000_000_000, source: 'system:lifecycle', payload: { handle: 'agent-1' } })
    buffer.record({ seq: 11, event_type: 'tool.completed', timestamp: 1_700_000_000_001, source: 'agent:turn-1', payload: { name: 'fs_read' } })
    registerUmbilicalReplayBuffer(ref.id, buffer)

    const all = await server.inject({ method: 'GET', url: '/agents/agent-1/umbilical/events' })
    expect(all.statusCode).toBe(200)
    const body = all.json()
    expect(body.log_enabled).toBe(true)
    expect(body.events).toEqual([
      { seq: 10, event_type: 'agent.loaded', timestamp: 1_700_000_000_000, source: 'system:lifecycle', payload: { handle: 'agent-1' }, truncated: false },
      { seq: 11, event_type: 'tool.completed', timestamp: 1_700_000_000_001, source: 'agent:turn-1', payload: { name: 'fs_read' }, truncated: false },
    ])
    expect(body.last_seq).toBe(11)
    // oldest_seq is the gap detector: since_seq < oldest_seq - 1 ⇒ re-snapshot.
    expect(body.oldest_seq).toBe(10)

    const partial = await server.inject({ method: 'GET', url: '/agents/agent-1/umbilical/events?since_seq=10' })
    expect(partial.statusCode).toBe(200)
    expect(partial.json().events.map((e: { seq: number }) => e.seq)).toEqual([11])

    const tail = await server.inject({
      method: 'GET',
      url: `/agents/agent-1/umbilical/events?since_seq=${body.last_seq}`,
    })
    expect(tail.statusCode).toBe(200)
    expect(tail.json()).toEqual(expect.objectContaining({ events: [], log_enabled: true, oldest_seq: 10 }))

    const limited = await server.inject({ method: 'GET', url: '/agents/agent-1/umbilical/events?limit=1' })
    expect(limited.statusCode).toBe(200)
    expect(limited.json().events).toHaveLength(1)

    const bad = await server.inject({ method: 'GET', url: '/agents/agent-1/umbilical/events?since_seq=abc' })
    expect(bad.statusCode).toBe(400)
  })
})
