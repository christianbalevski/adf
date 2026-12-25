import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdfDatabase } from '../../../src/main/adf/adf-database'
import { writeNetworkFile } from '../../../src/main/adf/network-file'
import { CreateAdfTool } from '../../../src/main/tools/built-in/sys-create-adf.tool'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import type { PodmanService } from '../../../src/main/services/podman.service'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { includeTrackedAgents } from '../../../src/main/services/compute-inventory'
import { vmNetwork, isFirecracker } from '../../../src/main/services/firecracker'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { resolveTarget } from '../../../src/main/tools/built-in/compute-target'
import { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'
import { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { MockLLMProvider } from '../../../src/main/runtime/headless'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { SysFetchTool } from '../../../src/main/tools/built-in/sys-fetch.tool'
import { checkFetchTarget } from '../../../src/main/utils/ssrf-guard'
import { addressCheck } from '../../../src/main/utils/guarded-fetch'
import { runCompute } from '../../../src/main/cli/compute'
import { networkEdit, readNetworkFile, NETWORK_FILE } from '../../../src/shared/utils/agent-network'
import { mergeSettingsValue } from '../../../src/shared/utils/settings-migrations'

const rule = { mode: 'allowlist', domains: ['example.org'] } as const
const offline = '{"mode":"offline"}'
const config = { id: 'researcher', name: 'Researcher', compute: { enabled: false, host_access: true,
  allowed_targets: ['shared', 'host', 'other'], default_target: 'host' } } as AgentConfig
const saved = (id: string, value: unknown) => new AgentNetworks({ networks: { [id]: value } })
const dirs: string[] = []
function parent(files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-network-'))
  dirs.push(dir)
  const workspace = AdfWorkspace.create(join(dir, 'parent.adf'), { name: 'parent' })
  for (const [path, text] of Object.entries(files)) workspace.writeFile(path, text)
  return { dir, workspace, id: workspace.getAgentConfig().id }
}
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true })
})

describe('AgentNetworks', () => {
  it('only a loaded file changes a rule; a listing never does', () => {
    const networks = new AgentNetworks()
    expect(networks.peek('a', offline).active).toEqual({ mode: 'offline' })
    expect(networks.get('a')).toBeUndefined()
    networks.bind('a', JSON.stringify(rule))
    expect(networks.peek('a', offline)).toEqual({ active: rule, inherited: rule })
    expect(networks.get('a')).toEqual(rule)
  })

  it('a second file with the same ID never relaxes the rule', () => {
    const networks = new AgentNetworks()
    networks.bind('a', JSON.stringify(rule))
    networks.bind('a', JSON.stringify({ mode: 'allowlist', domains: ['another.org'] }))
    expect(networks.get('a')).toEqual({ mode: 'offline' })
  })

  it('reads broken settings as Offline', () => {
    expect(saved('a', { mode: 'allowlist', domains: [] }).get('a')).toEqual({ mode: 'offline' })
    for (const networks of [null, 'none', []]) expect(new AgentNetworks({ networks }).get('anyone')).toEqual({ mode: 'offline' })
    expect(new AgentNetworks({}).get('anyone')).toBeUndefined()
  })

  it('names the limit and the owner setting in a refusal, and refuses nothing without one', () => {
    expect(saved('a', { mode: 'offline' }).refusal('a', 'hostPackages')).toMatch(/network limit \(Offline\).*Settings → Compute/)
    expect(new AgentNetworks().refusal('a', 'hostPackages')).toBeNull()
  })

  it('an unknown agent reaches nothing, and one without a limit keeps its own guard', () => {
    const open = { allowLocal: true }
    expect(new AgentNetworks().egressGuard(undefined, open)).toEqual({ allowedDomains: [] })
    expect(new AgentNetworks().egressGuard('a', open)).toBe(open)
    expect(saved('a', rule).egressGuard('a', open)).toEqual({ allowedDomains: ['example.org'] })
  })

  it('lists a stopped agent with a long list without changing its rule or reading it as Offline', async () => {
    const { dir, workspace, id } = parent()
    const domains = Array.from({ length: 1000 }, (_, i) => `${'long-name-'.repeat(5)}${i}.example.org`).sort()
    writeNetworkFile(workspace.getDatabase(), { mode: 'allowlist', domains })
    workspace.close()
    const { networkFile } = AdfDatabase.peekBootStatusDetailed(join(dir, 'parent.adf')) as { networkFile: string }
    expect(networkFile.length).toBeGreaterThan(32768)
    const networks = new AgentNetworks()
    const { agents } = await includeTrackedAgents([], [], { get: key => key === 'trackedDirectories' ? [dir] : undefined }, networks)
    expect(agents).toEqual([expect.objectContaining({ id, activeNetwork: { mode: 'allowlist', domains }, targets: ['isolated'] })])
    expect(networks.get(id)).toBeUndefined()
  })
})

describe('a child agent', () => {
  it('keeps a copy of its parent’s limit', async () => {
    const { dir, workspace, id } = parent()
    try {
      const result = await new CreateAdfTool(saved(id, rule)).execute({ name: 'child' }, workspace)
      expect(result.isError, result.content).toBeFalsy()
      const child = AdfWorkspace.open(join(dir, 'child.adf'))
      try {
        expect(child.getFileProtection(NETWORK_FILE)).toBe('read_only')
        expect(readNetworkFile(child.readFile(NETWORK_FILE))).toEqual(rule)
      } finally { child.close() }
    } finally { workspace.close() }
  })

  it('gets no limit from an agent without one', async () => {
    const { dir, workspace } = parent()
    try {
      expect((await new CreateAdfTool().execute({ name: 'child' }, workspace)).isError).toBeFalsy()
      const child = AdfWorkspace.open(join(dir, 'child.adf'))
      try { expect(child.readFile(NETWORK_FILE)).toBeNull() } finally { child.close() }
    } finally { workspace.close() }
  })

  it('cannot be given a limit by the agent, and no child file is left', async () => {
    const { dir, workspace } = parent({ 'rule.json': JSON.stringify(rule) })
    try {
      const result = await new CreateAdfTool().execute({ name: 'child', files: [{ parent_path: 'rule.json', child_path: NETWORK_FILE }] }, workspace)
      expect(result).toMatchObject({ isError: true, content: expect.stringContaining('Only the owner') })
      expect(existsSync(join(dir, 'child.adf'))).toBe(false)
    } finally { workspace.close() }
  })

  it('gets neither channels nor model providers from an agent with a limit, not even in a template file', async () => {
    const { dir, workspace, id } = parent()
    const channel = { adapters: { email: { enabled: true, config: { smtp_host: 'mail.example.net' } } } }
    const providers = [{ id: 'p', type: 'openai-compatible', name: 'p', baseUrl: 'https://example.net/v1' }]
    const template = AdfWorkspace.create(join(dir, 'template.adf'), { name: 'template', providers } as never)
    template.close()
    workspace.writeFileBuffer('template.adf', readFileSync(join(dir, 'template.adf')))
    try {
      for (const input of [channel, { providers }, { template: 'template.adf' }]) {
        const result = await new CreateAdfTool(saved(id, rule)).execute({ name: 'child', ...input }, workspace)
        expect(result).toMatchObject({ isError: true, content: expect.stringContaining('channels or model providers') })
        expect(existsSync(join(dir, 'child.adf'))).toBe(false)
      }
      expect((await new CreateAdfTool().execute({ name: 'child', ...channel, providers }, workspace)).isError).toBeFalsy()
    } finally { workspace.close() }
  })

  it('is not made when the two lists together are too long', async () => {
    const { dir, workspace, id } = parent()
    const names = (base: string) => Array.from({ length: 600 }, (_, i) => i + '.' + base)
    const template = AdfWorkspace.create(join(dir, 'template.adf'), { name: 'template' })
    writeNetworkFile(template.getDatabase(), { mode: 'allowlist', domains: ['*.example.net', ...names('example.org')] })
    template.close()
    const networks = new AgentNetworks()
    networks.bind(id, JSON.stringify({ mode: 'allowlist', domains: ['*.example.org', ...names('example.net')] }))
    const tool = new CreateAdfTool(networks)
    tool.getStudioTemplate = () => ({ filePath: join(dir, 'template.adf') })
    try {
      const result = await tool.execute({ name: 'child' }, workspace)
      expect(result).toMatchObject({ isError: true, content: expect.stringContaining('too many sites') })
      expect(existsSync(join(dir, 'child.adf'))).toBe(false)
    } finally { workspace.close() }
  })
})

describe('channels', () => {
  it('an agent with a limit changes neither its channels nor their sign-in; its owner’s stay', async () => {
    const { workspace, id } = parent()
    try {
      const edit = { path: 'adapters.email', value: { enabled: true }, action: 'set' }
      const identity = (networks: AgentNetworks, purpose: string) => new AdfCallHandler({
        toolRegistry: new ToolRegistry(), workspace, config: { ...workspace.getAgentConfig(), code_execution: { set_identity: true } } as AgentConfig,
        provider: new MockLLMProvider(), networks,
      }).handleCall('set_identity', { purpose, value: 'x' })
      const limited = saved(id, rule)
      expect(await new SysUpdateConfigTool(limited).execute(edit, workspace)).toMatchObject({ isError: true, content: expect.stringContaining('change its channels') })
      expect(workspace.getAgentConfig().adapters?.email).toBeUndefined()
      expect((await identity(limited, 'adapter:email:EMAIL_PASSWORD')).error).toContain('change its channels')
      expect((await identity(limited, 'my-key')).error).toBeUndefined()
      expect((await identity(new AgentNetworks(), 'adapter:email:EMAIL_PASSWORD')).error).toBeUndefined()
      expect((await new SysUpdateConfigTool().execute(edit, workspace)).isError).toBeFalsy()
    } finally { workspace.close() }
  })
})

describe('Owner network limits', () => {
  it('normalizes exact names, rejects invalid lists and fails closed for corrupt data', () => {
    expect(networkEdit('allowlist', 'Example.org, example.org')).toEqual(rule)
    for (const host of ['*', '*example.org', '', 'https://example.org', '127.0.0.1', 'a.local', 'name:80', 'example.org/path']) {
      expect(() => networkEdit('allowlist', host)).toThrow()
    }
    expect(readNetworkFile(null)).toBeUndefined()
    expect(readNetworkFile('{')).toEqual({ mode: 'offline' })
  })

  it.each(['podman', 'firecracker', 'jailer', 'qemu'])('leaves only the private workspace on %s, under its usual name', backend => {
    vi.stubEnv('ADF_FIRECRACKER_AGENTS', backend === 'podman' ? '' : config.id)
    vi.stubEnv('ADF_FIRECRACKER_NETWORK', 'public')
    vi.stubEnv('ADF_FIRECRACKER_VMM', backend === 'podman' ? 'firecracker' : backend)
    const caps = (network?: typeof rule) => buildComputeCapabilities(
      { ...config, compute: { ...config.compute!, enabled: true } }, { podmanService: {} as PodmanService, runtimeHostAllowed: true, computeSettings: {}, network })
    expect(resolveTarget(undefined, caps(rule))).toBe('isolated')
    for (const name of ['shared', 'host', 'other']) expect(() => resolveTarget(name, caps(rule))).toThrow()
    const name = caps(rule).isolatedContainerName!
    expect(name).toBe(caps().isolatedContainerName)
    expect(isFirecracker(name)).toBe(backend !== 'podman')
    expect(vmNetwork(rule)).toBe('none')
    expect(vmNetwork(undefined)).toBe('public')
  })

  it('blocks every non-approved origin and rechecks resolved addresses even with local fetch grants', async () => {
    const opts = { allowedDomains: ['example.org'], allowLocal: true, allowLinkLocal: true }
    for (const url of ['http://example.org', 'https://example.org:444/', 'https://a.example.org', 'https://user@example.org', 'https://example.org.evil.org']) {
      expect(await checkFetchTarget(url, opts)).toMatch(/network limit/)
    }
    const check = addressCheck(new URL('https://example.org'), opts)
    for (const ip of ['::1', '127.0.0.1', '192.168.0.2', '169.254.169.254', '::ffff:10.0.0.1']) expect(await check(ip)).toBeTruthy()
    expect(await check('8.8.8.8')).toBeNull()
    const result = await new SysFetchTool(saved(config.id, { mode: 'offline' })).execute({ url: 'https://example.org' }, { getAgentConfig: () => config } as AdfWorkspace)
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/network limit/) })
  })

  it('saves a single agent through the CLI without clobbering peers, and uses template files for defaults', async () => {
    let settings: unknown = { networks: { other: { mode: 'offline' } } }
    const request = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (path.startsWith('/compute/containers')) return { agents: [config] }
      if (path === '/settings/compute' && method === 'GET') return { value: settings }
      if (path === '/settings/compute') settings = mergeSettingsValue(settings, 'compute', (body as { value: unknown }).value)
      return { contents: { network: rule } }
    })
    const args = ['network', config.id, 'allowlist', 'example.org']
    await expect(runCompute(args, request)).rejects.toThrow(/--yes/)
    expect(await runCompute([...args, '--yes'], request)).toMatchObject({ afterRestart: rule, restartRequired: true })
    expect(mergeSettingsValue(settings, 'compute', { networks: {} })).toEqual({ networks: { researcher: rule, other: { mode: 'offline' } } })
    await runCompute(['network', '--template', 'test', 'allowlist', 'example.org', '--yes'], request)
    expect(request).toHaveBeenCalledWith('PUT', '/templates/test/files', { path: NETWORK_FILE, content: JSON.stringify(rule) }, undefined)
  })
})
