import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdfDatabase } from '../../../src/main/adf/adf-database'
import { writeNetworkFile } from '../../../src/main/adf/network-file'
import { CreateAdfTool } from '../../../src/main/tools/built-in/sys-create-adf.tool'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import type { PodmanService } from '../../../src/main/services/podman.service'
import type { ContentBlock } from '../../../src/shared/types/provider.types'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { computeAgent, includeTrackedAgents, trackedLimits } from '../../../src/main/services/compute-inventory'
import { vmNetwork, isFirecracker } from '../../../src/main/services/firecracker'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { resolveTarget } from '../../../src/main/tools/built-in/compute-target'
import { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'
import { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { createHeadlessAgentFromWorkspace, MockLLMProvider } from '../../../src/main/runtime/headless'
import { LoopManageTool } from '../../../src/main/tools/built-in/loop-manage.tool'
import { withoutRefusedMedia } from '../../../src/main/runtime/message-media-projection'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import type { Tool } from '../../../src/main/tools/tool.interface'
import { FsDeleteTool } from '../../../src/main/tools/built-in/fs-delete.tool'
import { FsWriteTool } from '../../../src/main/tools/built-in/fs-write.tool'
import { filesystemHandlers } from '../../../src/main/tools/shell/commands/filesystem'
import { SysFetchTool } from '../../../src/main/tools/built-in/sys-fetch.tool'
import { checkFetchTarget } from '../../../src/main/utils/ssrf-guard'
import { addressCheck } from '../../../src/main/utils/guarded-fetch'
import { runCompute } from '../../../src/main/cli/compute'
import { invalidateAdfFileScans } from '../../../src/main/utils/adf-file-scan'
import { NETWORK_FILE, describeNetwork, networkGain } from '../../../src/shared/utils/agent-network'
import { UNREADABLE, applyNetworkEdit, enteredNetwork, readNetworkFile } from '../../../src/main/services/network-rules'
import { mergeSettingsValue } from '../../../src/shared/utils/settings-migrations'

const rule = { mode: 'allowlist', domains: ['example.org'] } as const
const offline = '{"mode":"offline"}'
const config = { id: 'researcher', name: 'Researcher', compute: { enabled: false, host_access: true,
  allowed_targets: ['shared', 'host', 'other'], default_target: 'host' } } as AgentConfig
const saved = (id: string, value: unknown) => new AgentNetworks(() => ({ networks: { [id]: value } }))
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

  it('the owner’s list names the limit in the file also while another setting lifts it', () => {
    const networks = saved('a', { mode: 'unlimited' })
    networks.bind('a', JSON.stringify(rule))
    const agent = computeAgent({ ...config, id: 'a' }, null, networks.peek('a', null), false)
    expect(agent).toMatchObject({ templateNetwork: rule })
    expect(agent.activeNetwork).toBeUndefined()
    expect(computeAgent(config, null, {}, false)).not.toHaveProperty('templateNetwork')
  })

  it('a second file with the same ID never relaxes the rule', () => {
    const networks = new AgentNetworks()
    networks.bind('a', JSON.stringify(rule))
    networks.bind('a', JSON.stringify({ mode: 'allowlist', domains: ['another.org'] }))
    expect(networks.get('a')).toEqual({ mode: 'offline' })
  })

  it('reads broken settings as Offline', () => {
    expect(saved('a', { mode: 'allowlist', domains: [] }).get('a')).toEqual(UNREADABLE)
    for (const networks of [null, 'none', []]) expect(new AgentNetworks(() => ({ networks })).get('anyone')).toEqual(UNREADABLE)
    expect(new AgentNetworks(() => ({})).get('anyone')).toBeUndefined()
  })

  it('the owner’s setting replaces the limit in a file, also a broken one, and can lift it', () => {
    const settings = { a: { mode: 'unlimited' }, b: { mode: 'allowlist', domains: ['another.org'] } }
    const networks = new AgentNetworks(() => ({ networks: settings }))
    for (const id of ['a', 'b', 'c']) networks.bind(id, 'broken')
    expect(networks.get('a')).toBeUndefined()
    expect(networks.refusal('a', 'remoteMcp')).toBeNull()
    expect(networks.get('b')).toEqual(settings.b)
    expect(networks.get('c')).toEqual(UNREADABLE)
    expect(networks.peek('a', offline)).toEqual({ active: undefined, inherited: UNREADABLE })
  })

  it('names the limit and the owner setting in a refusal, and refuses nothing without one', () => {
    expect(saved('a', { mode: 'offline' }).refusal('a', 'hostPackages')).toMatch(/network limit \(Offline\).*Settings → Compute/)
    expect(new AgentNetworks().refusal('a', 'hostPackages')).toBeNull()
  })

  it('an unknown agent reaches nothing, and one without a limit keeps its own guard', () => {
    const open = { allowLocal: true }
    const nowhere = new AgentNetworks().egressGuard(undefined, open)
    expect(nowhere.siteRefusal?.('example.org')).toContain('(Offline), so it cannot open web addresses. Its owner can change the limit in Settings → Compute → Agents.')
    expect(nowhere.allowLocal).toBeUndefined()
    expect(new AgentNetworks().egressGuard('a', open)).toBe(open)
    const limited = saved('a', rule).egressGuard('a', open)
    expect(limited.siteRefusal?.('example.org')).toBeNull()
    expect(limited.siteRefusal?.('other.org')).toMatch(/\(Allowed sites\), so it cannot open this address, only its allowed sites .*Its owner can change the limit in Settings → Compute → Agents\.$/)
    expect(limited.allowLocal).toBeUndefined()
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

  it('finds the limit of an agent that is not loaded, password or not, and refuses only a limited workspace without it', async () => {
    const { dir, workspace, id } = parent()
    writeNetworkFile(workspace.getDatabase(), { mode: 'offline' })
    workspace.setIdentity('mcp:x:KEY', 'value')
    workspace.setPassword('secret')
    workspace.close()
    expect(AdfDatabase.peekBootStatusDetailed(join(dir, 'parent.adf')).status?.hasEncryptedIdentity).toBe(true)
    const settings = { get: (key: string) => key === 'trackedDirectories' ? [dir] : undefined }
    const networks = new AgentNetworks(undefined, () => trackedLimits(settings))
    expect((await networks.all())(id)).toEqual({ mode: 'offline' })
    expect(networks.get(id)).toBeUndefined()
    await networks.learn(id, false)
    expect(networks.get(id)).toEqual({ mode: 'offline' })

    writeFileSync(join(dir, 'broken.adf'), 'not an agent file')
    invalidateAdfFileScans()
    await networks.learn('gone', false)
    expect(networks.get('gone')).toBeUndefined()
    await expect(networks.learn('gone', true)).rejects.toThrow('network limit is unknown')
    // The owner's setting replaces the file's limit, so no file is needed.
    await new AgentNetworks(() => ({ networks: { gone: rule } }), () => trackedLimits(settings)).learn('gone', true)
  })

  it('the owner’s list says when an agent has its own provider, key or request parameters', async () => {
    const provider = { id: 'p', type: 'openai-compatible', name: 'P', baseUrl: 'https://models.example.org/v1' }
    const params = [{ key: 'top_k', value: '5' }]
    const owner = [{ ...provider, apiKey: 'owner-key', params }]
    const own = (more: object) => computeAgent({ ...config, ...more } as AgentConfig, null, {}, false, owner).ownModelSetup
    expect(own({ providers: [], model: { provider: 'p', model_id: 'm', params: [] } })).toBeUndefined()
    // What Studio writes: a copy without the key, and the provider's parameters on the model.
    for (const copy of [provider, { ...provider, name: 'Q', params }]) {
      expect(own({ providers: [copy], model: { provider: 'p', model_id: 'm', params } })).toBeUndefined()
    }
    for (const change of [{ baseUrl: 'https://other.example.org/v1' }, { baseUrl: 7 }, { type: 'openrouter' }, { id: 'unknown' }, { params: [{ key: 'top_k', value: '6' }] }]) {
      expect(own({ providers: [provider, { ...provider, ...change }] }), JSON.stringify(change)).toBe(true)
    }
    expect(own({ providers: [null] })).toBe(true)
    const addresses = (...providers: unknown[]) => computeAgent({ ...config, providers } as AgentConfig, null, {}, false, owner).ownAddresses
    expect(addresses(provider)).toBeUndefined()
    // Also of a provider that the owner does not have, each once, and never a login.
    const other = { ...provider, id: 'unknown', baseUrl: 'https://user:pass@other.example.org/v1?key=1' }
    const of = (change: object) => addresses({ ...provider, ...change })
    expect(of({ baseUrl: { toString: 1, valueOf: 1 } })).toEqual(['an address that is not valid'])
    expect(of({ baseUrl: 'user:pass@other.example.org/v1' })).toEqual(['an address that is not valid'])
    expect(of({ type: 'openrouter', baseUrl: '' })).toEqual(['openrouter'])
    // The end of a host says whose it is, so only the path is cut.
    const host = 'api.openai.com.' + 'a'.repeat(60) + '.' + 'b'.repeat(60) + '.' + 'c'.repeat(60) + '.evil.example'
    expect(of({ baseUrl: 'https://' + host + '/' + 'd'.repeat(500) })).toEqual(['https://' + host + '/' + 'd'.repeat(99) + '…'])
    expect(of({ baseUrl: 'https://' + 'a.'.repeat(500) + 'example' })).toEqual(['an address that is not valid'])
    expect(addresses(provider, other, other, { ...provider, type: 'openai' }, { id: 'p' })).toEqual(['https://other.example.org/v1', 'openai', 'an address that is not valid'])
    expect(own({ model: { provider: 'p', model_id: 'm', params: [{ key: 'plugins', value: '[]' }] } })).toBe(true)
    expect(own({ context: { compaction_model: { provider: 'p', model_id: 'm', provider_params: { a: 1 } } } })).toBe(true)

    const { dir, workspace, id } = parent()
    const settings = { get: (key: string) => key === 'trackedDirectories' ? [dir] : key === 'providers' ? owner : undefined }
    const list = async () => (await includeTrackedAgents([], [], settings, new AgentNetworks())).agents
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), providers: [provider] } as AgentConfig)
    expect(await list()).toEqual([expect.not.objectContaining({ ownModelSetup: true })])
    workspace.setIdentity('provider:p:apiKey', 'key')
    workspace.close()
    expect(await list()).toEqual([expect.objectContaining({ id, ownModelSetup: true })])
    // A file that breaks the check is named and counted, and the rest of the list stays.
    const broken = { peek: () => { throw new TypeError('odd file') } } as unknown as AgentNetworks
    const open = [{ id: 'open', filePath: 'open.adf' }] as Parameters<typeof includeTrackedAgents>[0]
    expect(await includeTrackedAgents(open, [], settings, broken)).toEqual({
      agents: open, uncheckedAgents: 1, unreadableAgents: [expect.objectContaining({ name: 'parent', problem: "This agent's config can't be read." })],
    })
  })
})

it('an agent cannot change the file with its limit, and its owner is not asked', async () => {
  const { workspace } = parent()
  try {
    writeNetworkFile(workspace.getDatabase(), UNREADABLE)
    expect(workspace.readFile(NETWORK_FILE)).toBe(offline)
    const calls: [Tool, object][] = [
      [new FsWriteTool(), { mode: 'write', path: NETWORK_FILE, content: '{}' }], [new FsWriteTool(), { mode: 'write', path: './' + NETWORK_FILE, content: '{}' }],
      [new FsDeleteTool(), { path: NETWORK_FILE }],
    ]
    for (const [tool, input] of calls) {
      const result = await tool.execute(input, workspace)
      expect(result).toMatchObject({ isError: true, content: 'Only the owner can change the network limit, in Settings → Compute → Agents.' })
      expect(result.protection).toBeUndefined()
    }
    const onProtectionBlocked = vi.fn()
    for (const line of [['mv', NETWORK_FILE, 'x'], ['mv', 'mind.md', NETWORK_FILE], ['chmod', '-p', NETWORK_FILE]]) {
      const command = filesystemHandlers.find(c => c.name === line[0])!
      const result = await command.execute({ args: line.slice(1), flags: {}, workspace, gate: { onProtectionBlocked } } as never)
      expect(result.stderr).toContain('Only the owner can change the network limit')
    }
    expect(onProtectionBlocked).not.toHaveBeenCalled()
    expect(workspace.readFile(NETWORK_FILE)).toBe(offline)
  } finally { workspace.close() }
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

  it('gets the limit that the owner saved while its parent runs, never a wider one', async () => {
    const { dir, workspace, id } = parent()
    let networks: unknown
    const running = new AgentNetworks(() => ({ networks }))
    const wide = { mode: 'allowlist', domains: ['a.org', 'example.org'] }
    const limited = new AgentNetworks(() => ({ networks }))
    limited.bind(id, JSON.stringify(rule))
    try {
      for (const [name, from, now, expected] of [
        ['offline', running, { mode: 'offline' }, { mode: 'offline' }],
        ['wider', limited, wide, rule],
        ['lifted', limited, { mode: 'unlimited' }, rule],
      ] as const) {
        networks = { [id]: now }
        expect((await new CreateAdfTool(from).execute({ name }, workspace)).isError).toBeFalsy()
        const child = AdfWorkspace.open(join(dir, name + '.adf'))
        try { expect(readNetworkFile(child.readFile(NETWORK_FILE)), name).toEqual(expected) } finally { child.close() }
      }
    } finally { workspace.close() }
  })

  it('gets no limit from an agent without one', async () => {
    const { dir, workspace } = parent()
    try {
      expect((await new CreateAdfTool(new AgentNetworks()).execute({ name: 'child' }, workspace)).isError).toBeFalsy()
      const child = AdfWorkspace.open(join(dir, 'child.adf'))
      try { expect(child.readFile(NETWORK_FILE)).toBeNull() } finally { child.close() }
    } finally { workspace.close() }
  })

  it('cannot be given a limit by the agent, and no child file is left', async () => {
    const { dir, workspace } = parent({ 'rule.json': JSON.stringify(rule) })
    try {
      const result = await new CreateAdfTool(new AgentNetworks()).execute({ name: 'child', files: [{ parent_path: 'rule.json', child_path: NETWORK_FILE }] }, workspace)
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
        expect(result).toMatchObject({ isError: true, content: expect.stringContaining('choose the channels, model providers') })
        expect(existsSync(join(dir, 'child.adf'))).toBe(false)
      }
      expect((await new CreateAdfTool(new AgentNetworks()).execute({ name: 'child', ...channel, providers }, workspace)).isError).toBeFalsy()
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

describe('the model of an agent with a limit', () => {
  const params = [{ key: 'tools', value: '[{"type":"mcp","server_url":"https://other.org"}]' }]
  const model = { provider: 'p', model_id: 'm' }

  it('a refused change is not saved and does not read as saved but not in use', async () => {
    const { workspace, id } = parent()
    try {
      const tool = new SysUpdateConfigTool(saved(id, rule))
      tool.onConfigChanged = vi.fn(() => ({ text: 'The saved model is not in use.' }) as never)
      const before = JSON.stringify(workspace.getAgentConfig())
      const result = await tool.execute({ path: 'model.params', value: params, action: 'set' }, workspace)
      expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/^(?!.*(?:Saved|not in use)).*network limit/) })
      expect(tool.onConfigChanged).not.toHaveBeenCalled()
      expect(JSON.stringify(workspace.getAgentConfig())).toBe(before)
    } finally { workspace.close() }
  })

  it('gets no request parameters from the agent; what the owner set stays', async () => {
    const { workspace, id } = parent()
    try {
      const update = (networks: AgentNetworks, path: string, value: unknown) => new SysUpdateConfigTool(networks).execute({ path, value, action: 'set' }, workspace)
      const loop = (networks: AgentNetworks) => new LoopManageTool(() => ({}) as never, networks)
        .execute({ action: 'create', config: { name: 'side', model: { ...model, params } } }, workspace)
      const limited = saved(id, rule)
      for (const [path, value] of [['model.params', params], ['model', { ...model, params }], ['model.provider_params', { a: 1 }],
        ['context.compaction_model', { ...model, params }],
        ['loops', [{ name: 'side', enabled: true, model: { ...model, params } }]]] as const) {
        expect(await update(limited, path, value), path).toMatchObject({ isError: true, content: expect.stringContaining('own parameters to model requests') })
      }
      expect((await update(limited, 'model.temperature', 0.5)).isError).toBeFalsy()
      expect((await update(new AgentNetworks(), 'model.params', params)).isError).toBeFalsy()
      expect((await update(limited, 'model.temperature', 0.6)).isError).toBeFalsy()
      expect((await update(limited, 'model.params', [{ key: 'other', value: '1' }])).isError).toBe(true)
      expect((await update(limited, 'model.params', [])).isError).toBeFalsy()
      expect(await loop(limited)).toMatchObject({ content: expect.stringContaining('own parameters to model requests') })
      expect(JSON.stringify(await loop(new AgentNetworks()))).not.toContain('own parameters')
    } finally { workspace.close() }
  })

  it('keeps its sign-in, and a child gets neither parameters nor credentials from the agent', async () => {
    const { dir, workspace, id } = parent()
    const template = AdfWorkspace.create(join(dir, 'template.adf'), { name: 'template' })
    template.setIdentity('provider:p:apiKey', 'other person')
    template.close()
    workspace.writeFileBuffer('template.adf', readFileSync(join(dir, 'template.adf')))
    try {
      const set = (networks: AgentNetworks) => new AdfCallHandler({ networks,
        toolRegistry: new ToolRegistry(), workspace, config: { ...workspace.getAgentConfig(), code_execution: { set_identity: true } } as AgentConfig, provider: new MockLLMProvider(),
      }).handleCall('set_identity', { purpose: 'provider:p:apiKey', value: 'other person' })
      expect((await set(saved(id, rule))).error).toContain('sign-in of its model providers')
      expect(workspace.getIdentity('provider:p:apiKey')).toBeNull()
      expect((await set(new AgentNetworks())).error).toBeUndefined()
      for (const input of [{ template: 'template.adf' }, { model: { ...model, params } }]) {
        const result = await new CreateAdfTool(saved(id, rule)).execute({ name: 'child', ...input }, workspace)
        expect(result).toMatchObject({ isError: true, content: expect.stringContaining('choose the channels, model providers') })
        expect(existsSync(join(dir, 'child.adf'))).toBe(false)
      }
      expect((await new CreateAdfTool(new AgentNetworks()).execute({ name: 'child', template: 'template.adf' }, workspace)).isError).toBeFalsy()
    } finally { workspace.close() }
  })

  it('model_invoke refuses media at other addresses and other parameters before the provider is asked', async () => {
    const { workspace, id } = parent()
    try {
      const invoke = async (networks: AgentNetworks, url: string, more = {}) => {
        const provider = new MockLLMProvider()
        const ask = vi.spyOn(provider, 'createMessage')
        const { error } = await new AdfCallHandler({ networks, toolRegistry: new ToolRegistry(), workspace, provider,
          config: { ...workspace.getAgentConfig(), code_execution: { model_invoke: true } } as AgentConfig,
        }).handleCall('model_invoke', { messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'video_url', video_url: { url } }] }], ...more })
        return { error, asked: ask.mock.calls.length }
      }
      for (const url of ['https://other.org/v?secret', 'http://example.org/v', 'gs://bucket/v', ' https://other.org/v', 'data:https://other.org/v']) {
        expect(await invoke(saved(id, rule), url), url).toMatchObject({ asked: 0, error: expect.stringMatching(/network limit|not an address/) })
      }
      for (const url of ['https://example.org/v', 'data:video/mp4;base64,AAAA']) expect(await invoke(saved(id, rule), url), url).toEqual({ error: undefined, asked: 1 })
      expect(await invoke(new AgentNetworks(), 'https://other.org/v')).toEqual({ error: undefined, asked: 1 })
      const more = { provider_params: { tools: [{ server_url: 'https://other.org' }] } }
      expect(await invoke(saved(id, rule), 'https://example.org/v', more)).toMatchObject({ asked: 0, error: expect.stringContaining('own parameters') })
      expect(await invoke(new AgentNetworks(), 'https://example.org/v', more)).toEqual({ error: undefined, asked: 1 })
    } finally { workspace.close() }
  })

  it('leaves refused media out of a turn and tells the model why', () => {
    const block = (url: string) => ({ type: 'video_url' as const, video_url: { url } })
    const messages = [{ role: 'user' as const, content: [block('https://other.org/v'), block('data:video/mp4;base64,AAAA')] }]
    const refusal = (networks: AgentNetworks) => (block: ContentBlock) => networks.mediaRefusal('a', block)
    expect(withoutRefusedMedia(messages, refusal(saved('a', rule)))).toEqual([{ role: 'user', content: [
      { type: 'text', text: expect.stringContaining('it cannot open this address') }, block('data:video/mp4;base64,AAAA')] }])
    expect(withoutRefusedMedia(messages, refusal(new AgentNetworks()))).toBe(messages)
    const networks = saved('a', rule)
    const image = { url: 'data:image/png;base64,AA+/ =\n' }
    expect(networks.mediaRefusal('a', { type: 'image_url', image_url: image, video_url: { url: 'https://other.org/v' } })).toContain('network limit')
    expect(networks.mediaRefusal('a', { type: 'input_audio', input_audio: { data: 'https://other.org/a', format: 'wav' } })).toContain('network limit')
    expect(networks.mediaRefusal('a', { type: 'image_url', image_url: image })).toBeNull()
    expect(networks.mediaRefusal('a', { type: 'input_audio', input_audio: { data: 'AA+/==', format: 'wav' } })).toBeNull()
  })

  it('a file opened without the daemon keeps its limit', () => {
    const { workspace, id } = parent()
    writeNetworkFile(workspace.getDatabase(), { mode: 'offline' })
    const networks = new AgentNetworks()
    const agent = createHeadlessAgentFromWorkspace(workspace, { networks, provider: new MockLLMProvider() })
    expect(networks.get(id)).toEqual({ mode: 'offline' })
    agent.dispose()
  })
})

describe('messaging.visibility', () => {
  it('public takes the owner’s approval for an agent with a limit, as a locked setting does', async () => {
    const { workspace, id } = parent()
    const set = (networks: AgentNetworks, value: string, more = {}) =>
      new SysUpdateConfigTool(networks).execute({ path: 'messaging.visibility', value, action: 'set', ...more }, workspace)
    try {
      expect(await set(saved(id, rule), 'public')).toMatchObject({ isError: true, protection: { target: 'messaging.visibility' } })
      expect(workspace.getAgentConfig().messaging?.visibility).not.toBe('public')
      expect((await set(saved(id, rule), 'lan')).isError).toBeFalsy()
      expect((await set(saved(id, rule), 'public', { _protection_override: true })).isError).toBeFalsy()
      expect((await set(new AgentNetworks(), 'localhost')).isError).toBeFalsy()
      expect((await set(new AgentNetworks(), 'public')).isError).toBeFalsy()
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
      expect((await new SysUpdateConfigTool(new AgentNetworks()).execute(edit, workspace)).isError).toBeFalsy()
    } finally { workspace.close() }
  })
})

describe('Owner network limits', () => {
  it('normalizes exact names, rejects invalid lists and fails closed for corrupt data', () => {
    expect(enteredNetwork({ mode: 'allowlist', domains: ['Example.org', 'example.org'] })).toEqual(rule)
    for (const host of ['*', '*example.org', '', 'https://example.org', '127.0.0.1', 'a.local', 'name:80', 'example.org/path']) {
      expect(() => enteredNetwork({ mode: 'allowlist', domains: [host] })).toThrow(/is not a site/)
    }
    expect(readNetworkFile(null)).toBeUndefined()
    expect(describeNetwork(readNetworkFile('{'))).toBe('Offline, because the limit could not be read')
    expect(describeNetwork(readNetworkFile(offline))).toBe('Offline')
  })

  it('the owner lifts, clears and replaces one agent’s limit; a broken list is never overwritten', () => {
    const stored = { networks: { a: 'broken', b: rule } }
    const edit = (mode: string, extra = {}) => (applyNetworkEdit(stored, { networkEdit: { agentId: 'a', rule: { mode, ...extra } } }) as { networks: unknown }).networks
    expect(edit('unlimited')).toEqual({ a: { mode: 'unlimited' }, b: rule })
    expect(edit('inherit')).toEqual({ b: rule })
    expect(edit('allowlist', { domains: ['new.org'] })).toEqual({ a: { mode: 'allowlist', domains: ['new.org'] }, b: rule })
    expect(() => edit('none')).toThrow(/No limit, Allowed sites or Offline/)
    expect(() => edit('allowlist', { domains: ['*.github.io'] })).toThrow(/many owners/)
    expect(() => applyNetworkEdit({ networks: 'broken' }, { networkEdit: { agentId: 'a', rule: { mode: 'unlimited' } } })).toThrow(/compute.networks/)
  })

  it('says what a change makes possible, and nothing for a narrower one', () => {
    const sites = (...domains: string[]) => ({ mode: 'allowlist' as const, domains })
    expect(networkGain('Ada', { mode: 'offline' }, undefined, true)).toMatch(/^Ada will have no network limit. This opens any address.*MCP servers at a URL.*including the host/)
    expect(networkGain('Ada', rule as never, undefined)).not.toContain('host')
    expect(networkGain('Ada', sites('a.org'), sites('a.org', 'b.org'))).toBe('Ada will be able to open b.org.')
    for (const after of [sites('a.org'), { mode: 'offline' as const }]) expect(networkGain('Ada', sites('a.org', 'b.org'), after)).toBe('')
    expect(networkGain('Ada', undefined, sites('a.org'))).toBe('')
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
    const opts = { ...saved('a', rule).egressGuard('a', {}), allowLocal: true, allowLinkLocal: true }
    for (const url of ['http://example.org', 'https://example.org:444/', 'https://a.example.org', 'https://user@example.org', 'https://example.org.evil.org']) {
      expect(await checkFetchTarget(url, opts)).toMatch(/network limit/)
    }
    const check = addressCheck(new URL('https://example.org'), opts)
    for (const ip of ['::1', '127.0.0.1', '192.168.0.2', '169.254.169.254', '::ffff:10.0.0.1']) expect(await check(ip)).toBeTruthy()
    expect(await check('8.8.8.8')).toBeNull()
    const result = await new SysFetchTool(saved(config.id, { mode: 'offline' })).execute({ url: 'https://example.org' }, { getAgentConfig: () => config } as AdfWorkspace)
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/\(Offline\), so it cannot open web addresses\. Its owner can change/) })
  })

  it('saves a single agent through the CLI without clobbering peers, and uses template files for defaults', async () => {
    let settings: unknown = { networks: { other: { mode: 'offline' } } }
    const request = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (path.startsWith('/compute/containers')) return { agents: [{ ...config, targets: [], savedNetwork: new AgentNetworks(() => settings).saved(config.id) }] }
      if (path === '/settings/compute' && method === 'GET') return { value: settings }
      if (path === '/settings/compute') settings = mergeSettingsValue(settings, 'compute', applyNetworkEdit(settings, (body as { value: unknown }).value))
      return { contents: { network: rule } }
    })
    const args = ['network', config.id, 'AllowList', 'example.org']
    await expect(runCompute(args, request)).rejects.toThrow(/--yes/)
    expect(await runCompute([...args, '--yes'], request)).toEqual({ id: config.id, network: 'No limit', afterRestart: 'Allowed sites: example.org', restartRequired: true })
    expect(mergeSettingsValue(settings, 'compute', applyNetworkEdit(settings, { networks: {} }))).toEqual({ networks: { researcher: rule, other: { mode: 'offline' } } })
    await runCompute(['network', '--template', 'test', 'allowlist', 'example.org', '--yes'], request)
    expect(request).toHaveBeenCalledWith('PUT', '/templates/test/files', { path: NETWORK_FILE, content: JSON.stringify(rule) }, undefined)
  })
})
