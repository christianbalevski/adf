import { describe, expect, it } from 'vitest'
import { AGENT_DEFAULTS, DEFAULT_TOOLS, type AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { authorizedCodeLines, authorizedCodeText, limitAccess, limitedAccessChoice, LIMITED_METHODS, LIMITED_TOOLS, type LimitedAccessInput } from '../../../src/shared/utils/limited-access'
import { restrictedMethods, toolIsRestricted } from '../../../src/shared/utils/tool-declarations'

/** Limited access uses only settings ADF has, and says what it changes. */
const input = (more: Partial<LimitedAccessInput> = {}): LimitedAccessInput => ({ authorizedFiles: [], openTasks: 0, registeredServers: [], ownContainer: false, ...more })
const base = (more: Partial<AgentConfig> = {}): AgentConfig => structuredClone({
  adf_version: '0.2', id: 'id-1', name: 'agent-1', description: '', state: 'idle', autonomous: false, instructions: '', context: {},
  model: { ...AGENT_DEFAULTS.model, provider: 'p', model_id: 'm' }, tools: DEFAULT_TOOLS, triggers: AGENT_DEFAULTS.triggers, security: { ...AGENT_DEFAULTS.security },
  limits: { ...AGENT_DEFAULTS.limits }, messaging: { ...AGENT_DEFAULTS.messaging }, metadata: { created_at: '', updated_at: '' }, ...more,
} as AgentConfig)
const tool = (name: string, more = {}) => ({ name, enabled: true, visible: true, restricted: false, ...more })
const text = (r: { changes: string[] }) => r.changes.join('\n')

describe('limited access', () => {
  it('changes nothing in the config it is given, and nothing a second time', () => {
    const before = base({
      tools: [tool('compute_exec'), tool('mcp_box_run')],
      mcp: { servers: [{ name: 'box', transport: 'stdio', command: 'x', run_location: 'host' }], new_tools_restricted: false },
      compute: { enabled: true, host_access: true, target: 'host', allowed_targets: ['host', 'shared'] } as AgentConfig['compute'],
    })
    const copy = structuredClone(before)
    const once = limitAccess(before, input())
    expect(before).toEqual(copy)
    expect(once.changes.length).toBeGreaterThan(0)
    const twice = limitAccess(once.config, input())
    expect(twice.changes).toEqual([])
    expect(twice.config).toEqual(once.config)
  })

  it('every tool that reaches outside needs approval, also one the file does not declare', () => {
    const { config, changes } = limitAccess(base({ tools: [tool('msg_send'), tool('sys_fetch', { enabled: false }), tool('fs_read'), tool('mcp_box_run'), tool('mcp_box_get')] }), input())
    for (const name of LIMITED_TOOLS.filter(n => DEFAULT_TOOLS.some(t => t.name === n))) expect(toolIsRestricted(name, config), name).toBe(true)
    expect(toolIsRestricted('mcp_box_run', config)).toBe(true)
    expect(config.tools.find(t => t.name === 'fs_read')).toEqual(tool('fs_read'))
    expect(config.tools.find(t => t.name === 'sys_fetch')?.enabled).toBe(false)
    expect(config.tools.find(t => t.name === 'sys_update_config')).toMatchObject({ restricted: true, locked: true })
    expect(changes.join('\n')).toMatch(/Need your approval for each call: .*msg_send/)
    expect(changes).toContain('2 MCP tools need your approval for each call')
  })

  it('every declaration of a tool named twice needs approval', () => {
    const { config } = limitAccess(base({ tools: [tool('msg_send', { restricted: true }), tool('msg_send')] }), input())
    expect(config.tools.filter(t => t.name === 'msg_send').every(t => t.restricted)).toBe(true)
  })

  it('a server of the file runs in a container; one in the settings and a remote one stay', () => {
    const servers = [
      { name: 'box', transport: 'stdio', command: 'x', run_location: 'host', host_requested: true },
      { name: 'mine', transport: 'stdio', command: 'x', run_location: 'host' },
      { name: 'web', transport: 'http', url: 'https://a.example' },
    ] as NonNullable<AgentConfig['mcp']>['servers']
    const shared = limitAccess(base({ mcp: { servers } }), input({ registeredServers: ['mine'] }))
    expect(shared.config.mcp!.servers).toEqual([{ name: 'box', transport: 'stdio', command: 'x', run_location: 'shared' }, servers[1], servers[2]])
    expect(text(shared)).toContain('Always run in a container, not on this computer: MCP server box')
    const own = limitAccess(base({ mcp: { servers } }), input({ registeredServers: ['mine'], ownContainer: true }))
    expect(own.config.mcp!.servers[0]).toEqual({ name: 'box', transport: 'stdio', command: 'x' })
  })

  it('tools of servers added later ask again', () => {
    const off = limitAccess(base({ mcp: { servers: [], new_tools_restricted: false } }), input())
    expect(off.config.mcp?.new_tools_restricted).toBe(true)
    expect(off.changes).toContain('Tools of MCP servers added later need your approval')
  })

  it('no target of the agent is this computer, and the others stay', () => {
    const only = limitAccess(base({ compute: { enabled: true, host_access: true, target: 'host', default_target: 'host', allowed_targets: ['host'] } as AgentConfig['compute'] }), input())
    expect(only.config.compute).toEqual({ enabled: true, host_access: false })
    const some = limitAccess(base({ compute: { enabled: true, allowed_targets: ['host', 'build'], default_target: 'build' } as AgentConfig['compute'] }), input())
    expect(some.config.compute).toEqual({ enabled: true, host_access: false, allowed_targets: ['build'], default_target: 'build' })
    expect(some.changes).toContain('No access to this computer')
  })

  it('connections, channels, stream programs, local addresses and the network of code are off', () => {
    const { config, changes } = limitAccess(base({
      stream_bind: { host_process_bind: true, allow_tcp_bind: true } as AgentConfig['stream_bind'],
      ws_connections: [{ id: 'c', url: 'wss://a.example', enabled: true }] as AgentConfig['ws_connections'],
      adapters: { telegram: { enabled: true }, email: { enabled: false } } as unknown as AgentConfig['adapters'],
      security: { ...base().security, allow_local_fetch: true, require_middleware_authorization: false },
      code_execution: { ...base().code_execution, network: true } as AgentConfig['code_execution'],
    }), input())
    expect(config.stream_bind).toMatchObject({ host_process_bind: false, allow_tcp_bind: false })
    expect(config.ws_connections![0].enabled).toBe(false)
    expect(config.adapters).toMatchObject({ telegram: { enabled: false }, email: { enabled: false } })
    expect(config.security).toMatchObject({ allow_local_fetch: false, require_middleware_authorization: true })
    expect(config.code_execution?.network).toBe(false)
    expect(restrictedMethods(config)).toEqual(expect.arrayContaining([...LIMITED_METHODS]))
    expect(changes.join('\n')).toMatch(/WebSocket connection off: wss:\/\/a\.example\nChannel off: telegram\n/)
  })

  it('names the code that loses its authorization and the calls that end', () => {
    const { changes } = limitAccess(base(), input({ authorizedFiles: ['lib/a.ts', 'lib/b\u202e.ts'], openTasks: 2 }))
    expect(changes.slice(0, 2)).toEqual(['Code no longer authorized: lib/a.ts, lib/b\uFFFD.ts', '2 unfinished tool calls in the file cancelled'])
  })
})

describe('what the review says', () => {
  it('names each authorized file and what its code may do', () => {
    expect(authorizedCodeText([])).toBeNull()
    expect(authorizedCodeText(undefined)).toBeNull()
    const [files, note] = authorizedCodeLines(['lib/a.ts', 'lib/b.ts'])
    expect(files).toBe('Authorized code: lib/a.ts, lib/b.ts')
    expect(note).toBe('Code in these files can use tools without asking you, including the ones that need your approval. Limited access removes this authorization; accepting the agent as it is keeps it.')
  })

  it('preselects limited access for an agent to claim, not for an own one, and not on an older daemon', () => {
    const identity = (needsClaim: boolean) => ({ needsClaim }) as never
    expect(limitedAccessChoice({ identity: identity(true), limitedAccess: { changes: ['x'] } })).toEqual({ preselected: true, changes: ['x'] })
    expect(limitedAccessChoice({ identity: identity(false), limitedAccess: { changes: ['x'] } })?.preselected).toBe(false)
    expect(limitedAccessChoice({ identity: identity(true) })).toBeNull()
  })
})
