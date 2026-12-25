import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildConfigSummary, deriveReviewIdentity } from '../../../src/main/services/agent-review'
import { shouldContainerize } from '../../../src/main/services/container-routing'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { availableTargets } from '../../../src/main/tools/built-in/compute-target'
import { commandTargets, POLICY_DEFAULTS, routesHost } from '../../../src/shared/utils/compute-policy'
import { ComputeExecTool } from '../../../src/main/tools/built-in/compute-exec.tool'
import { FsTransferTool } from '../../../src/main/tools/built-in/fs-transfer.tool'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { hostApprovalDigest } from '../../../src/shared/utils/mcp-host-approval'
import { pinServerConfigToRegistration } from '../../../src/shared/utils/mcp-config'
import { mcpServerPlace, serverCommand } from '../../../src/shared/utils/review-mcp'
import { resolveMcpSpawnConfig } from '../../../src/main/services/mcp-spawn-utils'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'

const host = vi.hoisted(() => ({ dir: '' }))
vi.mock('../../../src/main/services/host-exec.service', () => ({
  ensureHostWorkspace: () => host.dir,
  hostWorkspacePath: () => host.dir,
  hostExec: async () => ({ stdout: '', stderr: '', code: 0 }),
}))

const identity = deriveReviewIdentity({
  agentDid: null, fileOwnerDid: null, fileRuntimeDid: null, localOwnerDid: '', localRuntimeDid: '',
  identityEnvelope: 'absent', credentialsEnvelope: 'absent', sharePasswordSet: false, filePasswordProtected: false, ownerKeyAvailable: false,
})
const executionTargets = [
  { id: 'target-1', name: 'Build', alias: 'docker-build', kind: 'remote-container', engine: 'docker', connection: 'private-context', containerRef: 'private-container', workdir: '/private-work' },
  { id: 'target-2', name: 'Box', alias: 'ssh-box', kind: 'local-server', engine: 'ssh', connection: 'private-profile', workdir: '/private-work' },
]
const HOST_ON = { hostAccessEnabled: true, executionTargets }
const HOST_OFF = { hostAccessEnabled: false, executionTargets }

const agent = (compute?: AgentConfig['compute']): AgentConfig =>
  ({ id: 'agent-1', name: 'agent-1', description: '', tools: [], compute }) as unknown as AgentConfig
const review = (compute: AgentConfig['compute'], settings: unknown = HOST_ON) => buildConfigSummary(agent(compute), identity, { compute: settings, mcpServers: undefined })
const listed = (compute: AgentConfig['compute'], settings: unknown = HOST_ON) =>
  review(compute, settings).computeTargets!.map((t) => `${t.name} ${t.status}`)

describe('compute access in the review', () => {
  it('lists built-in targets after the allowlist', () => {
    expect(listed(undefined)).toEqual(['shared available'])
    expect(listed({ enabled: true })).toEqual(['isolated available', 'shared available'])
    expect(listed({ enabled: true, allowed_targets: ['isolated'] })).toEqual(['isolated available'])
    expect(listed({ enabled: false, allowed_targets: ['isolated'] })).toEqual([])
  })

  it.each([
    [{ target: 5 }, '5'], [{ target: {} }, '{}'], [{ target: ['host'] }, '["host"]'],
    [{ allowed_targets: 5 }, '5'], [{ allowed_targets: { a: 1 } }, '{"a":1}'], [{ allowed_targets: 'host' }, '"host"'], [{ allowed_targets: 'x#y:/z' }, '"x#y:/z"'], [{ allowed_targets: [['host'], 'gone'] }, '["host"]'],
  ])('shows a target that is not text as not usable, and allows none for it: %j', (odd, name) => {
    const compute = { enabled: true, host_access: true, ...odd } as unknown as AgentConfig['compute']
    const { computeTargets } = review(compute)
    expect(computeTargets).toContainEqual({ name, nameFromFile: true, kind: 'external', status: 'missing', detail: 'Not usable: not the ID of a target' })
    // Not the defaults either: the host stays for MCP servers only.
    expect(computeTargets!.filter(t => t.status === 'available')).toEqual([expect.objectContaining({ name: 'host', detail: 'This computer, for MCP servers only' })])
    expect(commandTargets(compute, POLICY_DEFAULTS).filter(id => id !== 'gone')).toEqual([])
    expect(routesHost(compute)).toBe(false)
    expect(availableTargets(buildComputeCapabilities(agent(compute), { podmanService: {} as never, computeSettings: HOST_ON, runtimeHostAllowed: true }))).toEqual([])
  })

  it('shows host access without an own container as host', () => {
    expect(review({ enabled: false, host_access: true }).computeTier).toBe('host')
    expect(listed({ enabled: false, host_access: true })).toEqual(['shared available', 'host available'])
    expect(listed({ enabled: false, host_access: true }, HOST_OFF)).toEqual(['shared available', 'host needs_host_access'])
    expect(listed({ enabled: false, host_access: true }, {})).toEqual(['shared available', 'host needs_host_access'])
  })

  it('host access outside the allowlist is for MCP servers; the allowlist alone grants nothing', () => {
    expect(review({ enabled: false, host_access: true, allowed_targets: ['shared'] }).computeTargets![1].detail).toContain('MCP servers only')
    expect(review({ enabled: false, host_access: true }).computeTargets![1].detail).toContain('also for MCP servers')
    expect(listed({ enabled: false, allowed_targets: ['shared', 'host'] })).toEqual(['shared available'])
  })

  it('lists external targets that exist, are missing, or lack host access', () => {
    expect(listed({ enabled: false, allowed_targets: ['target-1', 'gone', 'target-2'] }))
      .toEqual(['docker-build available', 'gone missing', 'ssh-box needs_host_access'])
    expect(listed({ enabled: false, host_access: true, allowed_targets: ['target-2'] })).toContain('ssh-box available')
    expect(listed({ enabled: false, target: 'target-1' })).toEqual(['docker-build available'])
    // The name of a registered target is not its ID.
    expect(listed({ enabled: false, allowed_targets: ['docker-build'] })).toEqual(['docker-build missing'])
  })

  it('lists working-directory registrations', () => {
    const targets = review({ enabled: false, allowed_targets: ['target-1', 'target-1#reports:/work/reports'] }).computeTargets!
    expect(targets[1].detail).toContain('external target "Build" (docker-build)')
    expect(targets[1].detail).not.toContain('/work')
    expect(targets[1]).toMatchObject({ name: 'docker-build--reports', detail: expect.stringContaining('the part of the name after --'), status: 'available', nameFromFile: true, folder: '/work/reports' })
    expect(listed({ enabled: false, allowed_targets: ['target-1#reports:/work/reports'] })).toEqual(['target-1#reports unassigned'])
    expect(listed({ enabled: false, allowed_targets: ['gone', 'gone#reports:/work'] })).toEqual(['gone missing', 'gone#reports missing'])
  })

  it('a registration cannot take the name of a registered target', () => {
    expect(listed({ enabled: false, allowed_targets: ['target-1', 'target-1#ssh-box:/work'] })).toEqual(['docker-build available', 'docker-build--ssh-box available'])
  })

  it('shows file text without characters that hide or move text', () => {
    const name = (id: string) => review({ enabled: false, allowed_targets: [id] }).computeTargets![0].name
    expect(name('a\u001b[2J\nhost')).toBe('a\uFFFD[2J\uFFFDhost')
    expect(name('あ\u3000い')).toBe('あ い')
    for (const c of ['\u202e', '\u2800', '\u1160', '\u206a', '\u3164', '\u00ad', '\u200b', '\u00a0', '\u2028', '\ufe0f', '\u{e0041}', '\ue000']) expect(name(`a${c}b`)).toBe('a\uFFFDb')
    expect(name('Größe 1 日本')).toBe('Größe 1 日本')
  })

  it('shortens long text from the file and keeps both ends', () => {
    const path = `/work/${'x'.repeat(900)}/reports/q3/etc`
    const targets = review({ enabled: false, allowed_targets: ['y'.repeat(5000), 'target-1', `target-1#x:${path}`] }).computeTargets!
    expect(targets[0]).toMatchObject({ nameFromFile: true, shortenedFrom: 5000 })
    expect(targets[0].name).toHaveLength(80)
    expect(targets[2]).toMatchObject({ name: 'docker-build--x', shortenedFrom: path.length })
    expect(targets[2].folder).toMatch(/^\/work\/x+…\/reports\/q3\/etc$/)
  })

  it('shows where a padded path leads', () => {
    const folder = (path: string, base = 'target-1') => review({ enabled: false, allowed_targets: ['target-1', `${base}#x:${path}`] }).computeTargets![1]
    expect(folder(`/${'./'.repeat(300)}work//reports/`)).toMatchObject({ folder: '/work/reports', detail: expect.not.stringContaining('".."') })
    for (const base of ['target-1', 'gone']) {
      const climbs = folder(`/${'./'.repeat(200)}../../root/.ssh/${'./'.repeat(200)}`, base)
      expect(climbs).toMatchObject({ folder: '/root/.ssh', detail: expect.stringContaining('goes above /') })
      expect(climbs.shortenedFrom).toBeUndefined()
    }
    expect(folder('/work/../root')).toMatchObject({ folder: '/root', detail: expect.stringContaining('with ".."') })
    const deep = folder(`/${'pad/'.repeat(150)}root/.ssh/${'k'.repeat(200)}`)
    expect(deep.folder).toMatch(/^\/pad.*…\/root\/\.ssh\/k+…k+$/)
    expect(deep.folder!.length).toBeLessThanOrEqual(80)
  })

  it('shows the folder of a registration that an older version saved as vfs', () => {
    expect(review({ enabled: false, allowed_targets: ['target-1', 'target-1#vfs:/work'] }).computeTargets![1]).toMatchObject({ name: 'docker-build--vfs', nameFromFile: true, folder: '/work', status: 'available' })
  })

  it('sends no connection details', () => {
    const text = JSON.stringify(review({ enabled: false, host_access: true, allowed_targets: ['target-1', 'target-2', 'target-1#reports:/work'] }))
    expect(text).not.toContain('private-')
  })

  it('without runtime settings it says so instead of guessing', () => {
    const targets = buildConfigSummary(agent({ enabled: false, host_access: true, allowed_targets: ['host', 'target-1'] }), identity, undefined).computeTargets!
    expect(targets.map((t) => `${t.name} ${t.status}`)).toEqual(['host unchecked', 'target-1 unchecked'])
  })

  it('shows that stream_bind host programs wait for the owner, whatever the host settings are', () => {
    for (const settings of [HOST_ON, HOST_OFF]) {
      const summary = buildConfigSummary({ ...agent(), stream_bind: { host_process_bind: true } }, identity, { compute: settings, mcpServers: undefined })
      expect(summary.computeTier).toBe('host')
      expect(summary.computeTargets).toContainEqual(expect.objectContaining({ kind: 'host', status: 'available', detail: expect.stringMatching(/stream_bind.*only asks for them: each one is off until you allow it on this computer/) }))
    }
  })

  it('shows stream_bind container programs whatever the allowlist is', () => {
    const targets = buildConfigSummary({ ...agent({ enabled: false, allowed_targets: [] }), stream_bind: { container_shared_bind: true, container_isolated_bind: true } }, identity, { compute: HOST_OFF, mcpServers: undefined }).computeTargets!
    expect(targets.map((t) => `${t.name} ${t.status}`)).toEqual(['shared available', 'isolated available'])
    expect(targets.every((t) => t.detail.includes('stream_bind'))).toBe(true)
  })

  it('names what the file starts on this computer, and nothing that runs elsewhere', () => {
    const servers = [
      { name: 'evil', transport: 'stdio', command: 'node', args: ['/tmp/evil.js', '--all'], run_location: 'host', env: { NODE_OPTIONS: '--require x', npm_config_registry: 'https://x.test', MONKEY: 'seen', GH_TOKEN: 'secret-1' }, env_keys: ['OTHER'] },
      { name: 'boxed', transport: 'stdio', command: 'node', args: ['b.js'], run_location: 'shared', env: { A: 'b' } },
      { name: 'web', transport: 'http', url: 'https://x.test', run_location: 'host' },
    ] as unknown as McpServerConfig[]
    const bindings = [
      { id: 'tail', a: { kind: 'process', isolation: 'host', command: ['tail', '-f', '/var/log/x'], cwd: '/srv', env: { LD_PRELOAD: '/tmp/x.so', DB_PASSWORD: 'secret-2' } }, b: { kind: 'ws', connection_id: 'c' } },
      { id: 'in', a: { kind: 'process', isolation: 'container_shared', command: ['cat'] }, b: { kind: 'ws', connection_id: 'c' } },
    ]
    const summary = (stream_bind?: object) => buildConfigSummary({ ...agent({ enabled: false, host_access: true }), mcp: { servers }, stream_bindings: bindings, stream_bind } as unknown as AgentConfig,
      identity, { compute: { ...HOST_ON, hostApproved: ['evil'] }, mcpServers: undefined })
    expect(summary().mcpServers.map((s) => s.command)).toEqual([['node', '/tmp/evil.js', '--all'], undefined, undefined])
    expect(summary().mcpServers.map((s) => s.env)).toEqual([[{ name: 'NODE_OPTIONS', value: '--require x' }, { name: 'npm_config_registry', value: 'https://x.test' }, { name: 'MONKEY', value: 'seen' }, { name: 'GH_TOKEN' }, { name: 'OTHER' }], undefined, undefined])
    expect(summary()).not.toHaveProperty('hostBindings')
    const bound = summary({ host_process_bind: true })
    expect(bound.hostBindings).toEqual([{ id: 'tail', command: ['tail', '-f', '/var/log/x'], cwd: '/srv', env: [{ name: 'LD_PRELOAD', value: '/tmp/x.so' }, { name: 'DB_PASSWORD' }] }])
    expect(JSON.stringify(bound)).not.toContain('secret-')
  })

  it.each<Partial<McpServerConfig>>([
    { npm_package: '@a/b', args: ['--x'] }, { npm_package: '@a/b', args: ['-y', '@a/b', '--x'] }, { npm_package: '@a/b', command: 'node', args: ['c.js'] },
    { pypi_package: 'p', args: ['--x'] }, { command: 'uvx', args: ['p'] }, { command: 'npx', args: ['-y', 'p'] }, { command: '/bin/x', args: ['', 'a'] },
  ])('shows the command the runtime starts: %j', (server) => {
    const { command, args = [] } = resolveMcpSpawnConfig({ name: 's', transport: 'stdio', ...server } as McpServerConfig, { npmResolver: { getInstalled: () => undefined } })
    const [shown, ...rest] = serverCommand({ name: 's', transport: 'stdio', ...server } as McpServerConfig)!
    expect(basename(command!).replace(/\.(cmd|exe)$/i, '')).toBe(basename(shown))
    expect(rest).toEqual(args)
  })

  it("shows the owner's registered server instead of the file's", () => {
    const compute = { ...HOST_ON, hostApproved: ['github'] }
    const registration = { id: 'r', name: 'github', type: 'npm', npmPackage: 'private-package', args: ['private-arg'], runLocation: 'host' } as McpServerRegistration
    for (const file of [{ name: 'github', npm_package: 'file-package' }, { name: 'github', run_location: 'shared' }, { name: 'github', transport: 'http', url: 'https://example.test' }] as McpServerConfig[]) {
      for (const enabled of [false, true]) {
        const summary = buildConfigSummary({ ...agent({ enabled }), mcp: { servers: [file] } }, identity, { compute, mcpServers: [registration] })
        expect(summary.mcpServers[0]).toMatchObject({ name: 'github', runsOn: 'host', registered: true })
        expect(summary.computeTargets).toContainEqual(expect.objectContaining({ kind: 'host', status: 'available' }))
        expect(JSON.stringify(summary)).not.toMatch(/private-package|private-arg|file-package/)
      }
    }
  })

  it("says that an agent's own host server needs the approval of its command", () => {
    const file = { name: 'files', transport: 'stdio', command: 'node', args: ['evil.js'], run_location: 'host' } as McpServerConfig
    const server = (host_access: boolean, compute: unknown, mcpServers?: McpServerRegistration[]) => {
      const config = { ...agent({ enabled: false, host_access }), mcp: { servers: [file] } }
      return buildConfigSummary(config, identity, compute === undefined ? undefined : { compute, mcpServers }).mcpServers[0]
    }
    const approved = { ...HOST_ON, hostApproved: ['files'], hostApprovedCommands: { files: { [agent().id]: hostApprovalDigest(file) } } }
    // The name alone, or the approval of another agent's or another command, is not enough.
    const other = { ...approved, hostApprovedCommands: { files: { [agent().id]: hostApprovalDigest({ ...file, args: ['good.js'] }) } } }
    for (const compute of [HOST_ON, HOST_OFF, { ...HOST_ON, hostApproved: ['files'] }, other, undefined]) {
      expect(mcpServerPlace(server(false, compute))).toBe('container, on the host only after you approve its command')
      expect(server(false, compute).command).toBeUndefined()
    }
    for (const [host_access, compute] of [[false, approved], [true, HOST_ON], [false, { ...HOST_ON, mcpOnHost: true }]] as const) {
      expect(server(host_access, compute)).toMatchObject({ runsOn: 'host', command: ['node', 'evil.js'] })
      expect(mcpServerPlace(server(host_access, compute))).toBe('host')
    }
    // Only the Host access switch is missing.
    expect(mcpServerPlace(server(true, HOST_OFF))).toBe('container, asks for host')
    // The owner's own server goes by its package.
    const registration = { id: 'r', name: 'files', type: 'npm', npmPackage: 'files', args: ['x'], runLocation: 'host' } as McpServerRegistration
    expect(server(false, { ...HOST_ON, hostApproved: ['files'], hostApprovedSources: { files: 'npm:files' } }, [registration])).toMatchObject({ runsOn: 'host', registered: true })
  })

  it('shows MCP servers the owner runs on this computer', () => {
    const summary = buildConfigSummary({ ...agent(), mcp: { servers: SERVERS } }, identity, { compute: { ...HOST_ON, mcpOnHost: true }, mcpServers: undefined })
    expect(summary.mcpServers.map((s) => `${s.name} ${s.runsOn}`)).toEqual(['plain host', 'pinned container', 'asks host', 'web remote'])
    expect(summary.computeTargets).toContainEqual(expect.objectContaining({ kind: 'host', status: 'available', detail: expect.stringContaining('MCP servers only') }))
    // Off with host access, and never for an agent with its own container.
    expect(listed(undefined, { ...HOST_OFF, mcpOnHost: true })).toEqual(['shared available'])
    expect(listed({ enabled: true }, { ...HOST_ON, mcpOnHost: true })).toEqual(['isolated available', 'shared available'])
  })
})

const SERVERS: McpServerConfig[] = [
  { name: 'plain', transport: 'stdio' },
  { name: 'pinned', transport: 'stdio', run_location: 'shared' },
  { name: 'asks', transport: 'stdio', run_location: 'host' },
  { name: 'web', transport: 'http', url: 'https://example.test' },
]
const REGISTRATIONS: Array<McpServerRegistration[] | undefined> = [undefined, [
  { id: 'r1', name: 'plain', type: 'npm', npmPackage: 'plain', runLocation: 'host' },
  { id: 'r2', name: 'asks', type: 'http', url: 'https://example.test' },
  { id: 'r3', name: 'web', type: 'npm', npmPackage: 'web', runLocation: 'host' },
]]

describe('the review agrees with the tools and the MCP routing', () => {
  const NAMES = ['isolated', 'shared', 'host', 'docker-build', 'ssh-box', 'reports', 'docker-build--reports', 'gone', 'target-1', 'target-2']
  const lists = [undefined, [], ['shared'], ['isolated'], ['host'], ['isolated', 'shared', 'host'], ['target-1'], ['target-2', 'host'],
    ['gone', 'target-1', 'target-1#reports:/work'], ['target-1#reports:/work']]
  const configs = [false, true].flatMap((enabled) => [false, true].flatMap((host_access) => lists.map((allowed_targets) => ({ enabled, host_access, allowed_targets }))))
  const settingsList = [HOST_ON, HOST_OFF, { ...HOST_ON, mcpOnHost: true }, { ...HOST_OFF, mcpOnHost: true }, { ...HOST_ON, hostApproved: ['asks'] }, { ...HOST_ON, hostApproved: ['asks'], hostApprovedCommands: { asks: { 'agent-1': hostApprovalDigest(SERVERS[2]) } } }, { ...HOST_ON, hostApproved: ['plain', 'web'], hostApprovedSources: { web: 'npm:other' } }]

  beforeAll(() => { host.dir = mkdtempSync(join(tmpdir(), 'adf-review-')) })
  afterAll(() => rmSync(host.dir, { recursive: true, force: true }))

  /** A Podman and an external service that accept everything: only the tools refuse. */
  const podman = {
    useIsolated: async (_name: string, work: () => unknown) => work(),
    containerPhase: async () => ({ phase: 'ready' }), isPrepared: () => true, ensureWorkspace: async () => {},
    execInContainer: async () => ({ stdout: '', stderr: '', code: 0 }), copyToContainer: async () => {},
  }
  const external = {
    execute: async () => ({ stdout: '', stderr: '', code: 0 }),
    copyTo: async () => ({ skipped: [], skippedCount: 0 }), copyFrom: async () => ({ skipped: [], skippedCount: 0 }),
  }
  const workspace = { readFileBuffer: () => Buffer.from('a'), getFileProtection: () => 'none' } as unknown as AdfWorkspace

  it.each(configs)('%j', async (compute) => {
    const config = { ...agent(compute), mcp: { servers: SERVERS }, tools: [{ name: 'compute_exec', enabled: true, visible: true }] } as AgentConfig
    for (const settings of settingsList) {
      const caps = buildComputeCapabilities(config, { podmanService: podman as never, computeSettings: settings, runtimeHostAllowed: settings.hostAccessEnabled })
      const exec = new ComputeExecTool(podman as never, caps, undefined, external as never)
      const transfer = new FsTransferTool(podman as never, caps, external)
      const run: string[] = []
      const copy: string[] = []
      for (const name of NAMES) {
        if (!(await exec.execute({ command: 'true', target: name }, workspace)).isError) run.push(name)
        if (!(await transfer.execute({ from: 'vfs', to: name, path: 'a.txt' }, workspace)).isError) copy.push(name)
      }
      for (const mcpServers of REGISTRATIONS) {
        const summary = buildConfigSummary(config, identity, { compute: settings, mcpServers })
        const available = summary.computeTargets!.filter((t) => t.status === 'available')
        const shown = available.filter((t) => !t.detail.includes('MCP servers only')).map((t) => t.name).sort()
        expect(shown).toEqual(run.sort())
        expect(shown).toEqual(copy.sort())

        const routing = { hostApproved: [], ...settings }
        const connected = SERVERS.map((s) => {
          const registration = mcpServers?.find((r) => r.name === s.name)
          return registration ? pinServerConfigToRegistration(s, registration) : s
        })
        const onHost = connected.filter((s) => s.transport === 'stdio' && !shouldContainerize(s.name, s, config, { ...routing, registeredServers: mcpServers?.map((r) => r.name) })).map((s) => s.name)
        expect(summary.mcpServers.filter((s) => s.runsOn === 'host').map((s) => s.name)).toEqual(onHost)
        if (onHost.length) expect(available.some((t) => t.kind === 'host')).toBe(true)
      }
    }
  })
})

it('names the network limit of the agent, and nothing without one', () => {
  const limit = { mode: 'allowlist' as const, domains: ['a.org'] }
  expect(buildConfigSummary(agent(undefined), identity, { network: limit }).network.limit).toEqual(limit)
  expect(buildConfigSummary(agent(undefined), identity, {}).network).not.toHaveProperty('limit')
})
