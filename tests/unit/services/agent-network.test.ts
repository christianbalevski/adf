import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CreateAdfTool } from '../../../src/main/tools/built-in/sys-create-adf.tool'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import type { PodmanService } from '../../../src/main/services/podman.service'
import { loadComputePolicy } from '../../../src/main/services/compute-policy'
import { agentNetwork, bindRule, restrictedName } from '../../../src/main/services/agent-network'
import { vmNetwork, isFirecracker } from '../../../src/main/services/firecracker'
import { prepareAgentMcpContainer } from '../../../src/main/services/mcp-container-ready'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { resolveTarget } from '../../../src/main/tools/built-in/compute-target'
import { SysFetchTool } from '../../../src/main/tools/built-in/sys-fetch.tool'
import { checkFetchTarget } from '../../../src/main/utils/ssrf-guard'
import { addressCheck } from '../../../src/main/utils/guarded-fetch'
import { runCompute } from '../../../src/main/cli/compute'
import { networkEdit, readNetworkFile, NETWORK_FILE } from '../../../src/shared/utils/agent-network'
import { mergeSettingsValue } from '../../../src/shared/utils/settings-migrations'

const rule = { mode: 'allowlist', domains: ['example.org'] } as const
const config = { id: 'researcher', name: 'Researcher', compute: { enabled: false, host_access: true,
  allowed_targets: ['shared', 'host', 'other'], default_target: 'host' } } as AgentConfig
afterEach(() => { loadComputePolicy({}); vi.unstubAllEnvs() })

describe('Owner network limits', () => {
  it('enforces a restricted parent’s limit in a new child even with a supplied file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-child-policy-'))
    const parent = AdfWorkspace.create(join(dir, 'parent.adf'), { name: 'parent' })
    try {
      const id = parent.getAgentConfig().id
      loadComputePolicy({ networks: { [id]: { mode: 'offline' } } })
      parent.writeFile('broader.json', JSON.stringify(rule))
      const result = await new CreateAdfTool().execute({
        name: 'child', files: [{ parent_path: 'broader.json', child_path: NETWORK_FILE }],
      }, parent)
      expect(result.isError, result.content).toBeFalsy()
      const child = AdfWorkspace.open(join(dir, 'child.adf'))
      try {
        expect(child.getFileProtection(NETWORK_FILE)).toBe('read_only')
        expect(readNetworkFile(child.readFile(NETWORK_FILE))).toEqual({ mode: 'offline' })
      } finally { child.close() }
    } finally { parent.close(); rmSync(dir, { force: true, recursive: true }) }
  })

  it('refuses an oversized composed policy before creating the child file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-child-limit-'))
    const parent = AdfWorkspace.create(join(dir, 'parent.adf'), { name: 'parent' })
    try {
      const names = (base: string) => Array.from({ length: 600 }, (_, i) => i + '.' + base)
      bindRule(parent.getAgentConfig().id, { mode: 'allowlist', domains: ['*.example.org', ...names('example.net')] })
      parent.writeFile('rule.json', JSON.stringify({ mode: 'allowlist', domains: ['*.example.net', ...names('example.org')] }))
      const result = await new CreateAdfTool().execute({ name: 'child', files: [{ parent_path: 'rule.json', child_path: NETWORK_FILE }] }, parent)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('network policy is too large')
      expect(existsSync(join(dir, 'child.adf'))).toBe(false)
    } finally { parent.close(); rmSync(dir, { force: true, recursive: true }) }
  })

  it('normalizes exact names, rejects invalid lists and fails closed for corrupt data', () => {
    expect(networkEdit('allowlist', 'Example.org, example.org')).toEqual(rule)
    for (const host of ['*', '*example.org', '', 'https://example.org', '127.0.0.1', 'a.local', 'name:80', 'example.org/path']) {
      expect(() => networkEdit('allowlist', host)).toThrow()
    }
    expect(readNetworkFile(null)).toBeUndefined()
    expect(readNetworkFile('{')).toEqual({ mode: 'offline' })
    loadComputePolicy({ networks: { researcher: { mode: 'allowlist', domains: [] } } })
    expect(agentNetwork(config.id)).toEqual({ mode: 'offline' })
  })

  it.each(['podman', 'firecracker', 'jailer', 'qemu'])('applies the same private-only rule on %s', async backend => {
    vi.stubEnv('ADF_FIRECRACKER_AGENTS', backend === 'podman' ? '' : config.id)
    vi.stubEnv('ADF_FIRECRACKER_NETWORK', 'public')
    vi.stubEnv('ADF_FIRECRACKER_VMM', backend === 'podman' ? 'firecracker' : backend)
    loadComputePolicy({ networks: { researcher: rule } })
    const podman = { ensureRunning: vi.fn(), ensureIsolatedRunning: vi.fn(), findPodman: async () => 'podman' } as unknown as PodmanService
    const caps = buildComputeCapabilities(config, { podmanService: podman, runtimeHostAllowed: true, computeSettings: {} })
    expect(resolveTarget(undefined, caps)).toBe('isolated')
    for (const name of ['shared', 'host', 'other']) expect(() => resolveTarget(name, caps)).toThrow()
    const name = caps.isolatedContainerName!
    expect(restrictedName(name)).toBe(true)
    expect(isFirecracker(name)).toBe(backend !== 'podman')
    expect(vmNetwork(name)).toBe('none')
    await expect(prepareAgentMcpContainer(podman, 'test', false, config, 'file')).rejects.toThrow(/shared MCP/)
    expect(podman.ensureRunning).not.toHaveBeenCalled()
    bindRule(config.id, { mode: 'allowlist', domains: ['another.org'] })
    expect(agentNetwork(config.id)).toEqual({ mode: 'offline' })
  })

  it('blocks every non-approved origin and rechecks resolved addresses even with local fetch grants', async () => {
    const opts = { allowedDomains: ['example.org'], allowLocal: true, allowLinkLocal: true }
    for (const url of ['http://example.org', 'https://example.org:444/', 'https://a.example.org', 'https://user@example.org', 'https://example.org.evil.org']) {
      expect(await checkFetchTarget(url, opts)).toMatch(/Network policy/)
    }
    const check = addressCheck(new URL('https://example.org'), opts)
    for (const ip of ['::1', '127.0.0.1', '192.168.0.2', '169.254.169.254', '::ffff:10.0.0.1']) expect(await check(ip)).toBeTruthy()
    expect(await check('8.8.8.8')).toBeNull()
    loadComputePolicy({ networks: { researcher: { mode: 'offline' } } })
    const tool = new SysFetchTool()
    const result = await tool.execute({ url: 'https://example.org' }, { getAgentConfig: () => config } as AdfWorkspace)
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/Network policy/)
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
