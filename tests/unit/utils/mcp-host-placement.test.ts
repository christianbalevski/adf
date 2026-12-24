/**
 * "Runs on" as Studio shows it (mcp-host-placement.ts) is the runtime's own
 * routing (container-routing.ts): every combination of the agent's choice,
 * its host access, the runtime switch and the approval list agrees. The
 * agent's chip changes only the agent; Allow is the one write to the
 * runtime's approval, and it records the package.
 */
import { describe, expect, it } from 'vitest'
import { shouldContainerize, shouldIsolate } from '../../../src/main/services/container-routing'
import { agentServerPlacement, allowHostPatch, allowHostTip, registrationPlacement, usedServerPlacement } from '../../../src/shared/utils/mcp-host-placement'
import { hostApprovalDigest } from '../../../src/shared/utils/mcp-host-approval'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'

const server = (over: Partial<McpServerConfig> = {}): McpServerConfig =>
  ({ name: 'files', transport: 'stdio', npm_package: '@scope/files', ...over }) as McpServerConfig

describe('an agent server\'s Runs on', () => {
  it('matches container-routing for every combination', () => {
    for (const run_location of [undefined, 'shared', 'host'] as const) {
      for (const enabled of [false, true]) {
        for (const host_access of [false, true]) {
          for (const hostAccessEnabled of [false, true]) {
            for (const approved of [[], ['files']]) {
              for (const sources of [undefined, { files: 'npm:@scope/files' }, { files: 'npm:@other/files' }]) {
               for (const [mcpOnHost, over, digest, registered] of [
                 [false, {}, false, false], [true, {}, false, false], [false, { command: 'node' }, false, false], [false, { command: 'node' }, true, false], [false, { command: 'node' }, false, true],
               ] as const) {
                const s = server({ run_location, ...over })
                const agent = { id: 'a1', compute: { enabled, host_access } } as unknown as AgentConfig
                const runtime = { hostAccessEnabled, hostApproved: approved, hostApprovedSources: sources, mcpOnHost, ...(digest ? { hostApprovedCommands: { files: { a1: hostApprovalDigest(s) } } } : {}), registeredServers: registered ? ['files'] : [] }
                const got = agentServerPlacement(s, agent, runtime)
                const onHost = !shouldContainerize(s.name, s, agent, runtime)
                const expected = onHost ? 'Host' : run_location === 'shared' || !shouldIsolate(agent) ? 'Shared' : 'Isolated'
                expect(got.runsOn, JSON.stringify({ run_location, enabled, host_access, runtime })).toBe(expected)
                expect(got.gap === null, 'gap only while a host choice is held back').toBe(run_location !== 'host' || onHost)
               }
              }
            }
          }
        }
      }
    }
  })

  it('says which approval is missing', () => {
    const s = server({ run_location: 'host' })
    expect(agentServerPlacement(s, { id: 'a1', compute: { host_access: true } }, { hostAccessEnabled: false, hostApproved: [] }).gap).toBe('host-access')
    expect(agentServerPlacement(s, { id: 'a1' }, { hostAccessEnabled: true, hostApproved: [] }).gap).toBe('server')
    expect(agentServerPlacement({ ...s, command: 'node' }, { id: 'a1' }, { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' } }).gap).toBe('command')
    expect(allowHostTip('command')).toMatch(/does not cover/)
    expect(allowHostTip('host-access')).toMatch(/Settings → Compute/)
    expect(allowHostTip('server')).toMatch(/Settings → Compute/)
  })
})

describe('a server that is in Settings', () => {
  const s = server({ run_location: 'host' })
  const onHost = { hostAccessEnabled: true, hostApproved: ['files'], mcpOnHost: true }
  const reg: McpServerRegistration = { id: 'mcp:1', name: 'files', type: 'npm', npmPackage: '@scope/files', runLocation: 'shared', keepsOwnContainer: true }

  it('runs where the registration says, not where the agent file says', () => {
    expect(usedServerPlacement(s, { id: 'a1' }, [reg], onHost)).toMatchObject({ label: 'Shared', gap: null, setBy: 'settings' })
    expect(usedServerPlacement(s, { id: 'a1', compute: { enabled: true } }, [reg], onHost)).toMatchObject({ label: 'Isolated', setBy: 'settings' })
    expect(usedServerPlacement(server(), { id: 'a1' }, [{ ...reg, runLocation: 'host' }], onHost)).toMatchObject({ label: 'Host', setBy: 'settings' })
    expect(usedServerPlacement(s, { id: 'a1' }, [{ ...reg, name: 'other' }], onHost)).toMatchObject({ label: 'Host', setBy: 'agent' })
  })

  it('an approval covers a registered server by package, an agent\'s own by command', () => {
    const custom = server({ npm_package: undefined, source: 'custom', command: 'node', run_location: 'host' })
    const runtime = { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'custom' } }
    expect(usedServerPlacement(custom, { id: 'a1' }, [{ id: 'mcp:1', name: 'files', type: 'custom', command: 'node', runLocation: 'host' }], runtime)).toMatchObject({ label: 'Host', gap: null })
    expect(usedServerPlacement(custom, { id: 'a1' }, [], runtime)).toMatchObject({ label: 'Shared', gap: 'command' })
    expect(usedServerPlacement(custom, { id: 'a1' }, [], { ...runtime, hostApprovedCommands: { files: { a1: hostApprovalDigest(custom) } } })).toMatchObject({ label: 'Host', gap: null })
  })

  it('a remote server is not shown on the host', () => {
    expect(usedServerPlacement(server({ transport: 'http' }), { id: 'a1' }, [], onHost)).toMatchObject({ label: 'Remote', setBy: 'none' })
  })
})

describe('Allow', () => {
  it('turns the switch on, and approves the server for its package only when the agent has no host access', () => {
    const runtime = { hostAccessEnabled: false, hostApproved: ['other'], hostApprovedSources: { other: 'npm:other' } }
    expect(allowHostPatch('files', 'npm:@scope/files', false, runtime)).toEqual({ hostAccessEnabled: true })
    expect(allowHostPatch('files', 'npm:@scope/files', true, runtime)).toEqual({
      hostAccessEnabled: true,
      hostApproved: ['other', 'files'],
      hostApprovedSources: { other: 'npm:other', files: 'npm:@scope/files' },
    })
  })
})

describe('a Settings → MCP registration\'s Runs on', () => {
  const reg = (over: Partial<McpServerRegistration> = {}): McpServerRegistration =>
    ({ id: 'reg-1', name: 'files', type: 'npm', npmPackage: '@scope/files', runLocation: 'host', ...over }) as McpServerRegistration

  it('host only when chosen, switched on, and approved for its package', () => {
    expect(registrationPlacement(reg({ runLocation: undefined }), { hostAccessEnabled: true, hostApproved: ['files'] })).toEqual({ runsOnHost: false, gap: null })
    expect(registrationPlacement(reg(), { hostAccessEnabled: false, hostApproved: ['files'] })).toEqual({ runsOnHost: false, gap: 'host-access' })
    expect(registrationPlacement(reg(), { hostAccessEnabled: true, hostApproved: [] })).toEqual({ runsOnHost: false, gap: 'server' })
    expect(registrationPlacement(reg(), { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@other/files' } }).runsOnHost).toBe(false)
    expect(registrationPlacement(reg(), { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' } })).toEqual({ runsOnHost: true, gap: null })
    expect(registrationPlacement(reg({ type: 'http', url: 'https://mcp.example.com' }), { hostAccessEnabled: true, hostApproved: ['files'] }).runsOnHost).toBe(false)
  })

  it('with MCP servers on this computer accepted: host unless the container was chosen', () => {
    const runtime = { hostAccessEnabled: true, hostApproved: [], mcpOnHost: true }
    expect(registrationPlacement(reg({ runLocation: undefined }), { ...runtime, hostAccessEnabled: false }).runsOnHost).toBe(false)
    expect(registrationPlacement(reg({ runLocation: undefined }), runtime)).toEqual({ runsOnHost: true, gap: null })
    expect(registrationPlacement(reg(), runtime)).toEqual({ runsOnHost: true, gap: null })
    expect(registrationPlacement(reg({ runLocation: 'shared' }), runtime).runsOnHost).toBe(false)
    expect(registrationPlacement(reg({ type: 'http', url: 'https://mcp.example.com' }), runtime).runsOnHost).toBe(false)
  })
})

describe('the agent Config chip', () => {
  it('writes only the agent; the runtime approval changes only through a confirmed Allow', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const src = readFileSync(join(__dirname, '../../../src/renderer/components/agent/AgentConfig.tsx'), 'utf-8')
    expect(src).not.toContain('Auto-update Settings host approval list')
    expect(src).not.toContain('compute.hostApproved = approved')
    expect(src).toContain('await confirmHost({')
    expect(src).toContain('usedServerPlacement(s, local, mcpRegistrations, runtimeApproval)')
  })
})
