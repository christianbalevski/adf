import { describe, expect, it } from 'vitest'
import { AGENT_DEFAULTS, BUILT_IN_TOOLS, DEFAULT_TOOLS, type AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { CODE_EXECUTION_METHODS } from '../../../src/main/runtime/adf-call-handler'
import { authorizedCodeCount, authorizedCodeLines, authorizedCodeText, choiceResetText, limitAccess, limitedAccessChoice, LIMITED_METHODS, LIMITED_TOOLS, type LimitedAccessInput } from '../../../src/shared/utils/limited-access'
import { limitedAccessLines } from '../../../src/shared/utils/review-lines'
import { restrictedMethods, toolIsRestricted } from '../../../src/shared/utils/tool-declarations'

/** Limited access uses only settings ADF has, and says what it changes. */
const input = (more: Partial<LimitedAccessInput> = {}): LimitedAccessInput => ({ authorizedFiles: [], openTasks: 0, registeredServers: [], ownContainer: false, networkLimit: false, ...more })
const base = (more: Partial<AgentConfig> = {}): AgentConfig => structuredClone({
  adf_version: '0.2', id: 'id-1', name: 'agent-1', description: '', state: 'idle', autonomous: false, instructions: '', context: {},
  model: { ...AGENT_DEFAULTS.model, provider: 'p', model_id: 'm' }, tools: DEFAULT_TOOLS, triggers: AGENT_DEFAULTS.triggers, security: { ...AGENT_DEFAULTS.security },
  limits: { ...AGENT_DEFAULTS.limits }, messaging: { ...AGENT_DEFAULTS.messaging }, metadata: { created_at: '', updated_at: '' }, ...more,
} as AgentConfig)
const tool = (name: string, more = {}) => ({ name, enabled: true, visible: true, restricted: false, ...more })
const text = (r: { changes: string[] }) => r.changes.join('\n')

/**
 * Built-in tools that stay without approval: they work inside the agent or its
 * runtime, end something, or run code that asks for each tool it calls.
 * ws_send needs a connection that was approved or came in. A new tool goes
 * here or into LIMITED_TOOLS.
 */
const NOT_LIMITED = [
  'adf_shell', 'agent_discover', 'ask', 'chat_info', 'db_execute', 'db_query', 'fs_delete', 'fs_list', 'fs_read', 'fs_write',
  'loop_clear', 'loop_compact', 'loop_list', 'loop_manage', 'loop_send', 'msg_delete', 'msg_list', 'msg_read', 'msg_update', 'say',
  'stream_bindings', 'stream_unbind', 'sys_code', 'sys_delete_meta', 'sys_delete_timer', 'sys_get_config', 'sys_get_meta', 'sys_lambda',
  'sys_list_timers', 'sys_set_meta', 'sys_set_state', 'sys_set_timer', 'ws_connections', 'ws_disconnect', 'ws_send',
]
/** Methods of code that stay open to code without authorization. */
const NOT_LIMITED_METHODS = ['model_invoke', 'sys_lambda', 'loop_inject', 'identity_status', 'emit_event', 'attestation_list', 'attestation_add']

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

  it('every built-in tool and code method is in one of the two lists', () => {
    expect([...LIMITED_TOOLS, ...NOT_LIMITED].sort()).toEqual(BUILT_IN_TOOLS.map(t => t.name).sort())
    expect([...LIMITED_METHODS, ...NOT_LIMITED_METHODS].sort()).toEqual([...CODE_EXECUTION_METHODS].sort())
  })

  it.each([
    'compute_exec', 'fs_transfer', 'stream_bind', 'sys_update_config', 'sys_create_adf', 'mcp_install', 'mcp_restart', 'mcp_uninstall',
    'npm_install', 'npm_uninstall', 'sys_fetch', 'ws_connect', 'msg_send',
  ])('%s needs approval when the file has it open', (name) => {
    const { config, changes } = limitAccess(base({ tools: [tool(name)] }), input())
    expect(toolIsRestricted(name, config)).toBe(true)
    expect(text({ changes })).toContain(name)
  })

  it.each(['task_resolve', 'get_identity', 'set_identity', 'attestation_issue'])('%s is only for authorized code', (method) => {
    expect(restrictedMethods(limitAccess(base({ code_execution: { restricted_methods: [] } as unknown as AgentConfig['code_execution'] }), input()).config)).toContain(method)
  })

  it.each(['host_process_bind', 'container_shared_bind', 'container_isolated_bind', 'allow_tcp_bind'])('%s alone is turned off', (key) => {
    const { config, changes } = limitAccess(base({ stream_bind: { [key]: true, tcp_allowlist: [] } }), input())
    expect(config.stream_bind).toEqual({ host_process_bind: false, container_shared_bind: false, container_isolated_bind: false, allow_tcp_bind: false, tcp_allowlist: [] })
    expect(changes).toContain('stream_bind starts no programs and opens no TCP connections')
  })

  it.each([false, 0, '', NaN])('middleware needs authorization again when its switch reads as off: %j', (value) => {
    const off = limitAccess(base({ security: { require_middleware_authorization: value } as unknown as AgentConfig['security'] }), input())
    expect(off.config.security?.require_middleware_authorization).toBe(true)
    expect(off.changes).toContain('Middleware runs only from code you authorized')
  })

  it.each([true, null, undefined])('middleware that needs authorization already is no change: %j', (value) => {
    const on = limitAccess(base({ security: { require_middleware_authorization: value } as unknown as AgentConfig['security'] }), input())
    expect(text(on)).not.toContain('Middleware')
  })

  it('takes a file with missing and mistyped values', () => {
    const odd = {
      tools: [{ enabled: true }, { name: 5 }, tool('msg_send')],
      mcp: { servers: [{ transport: 'stdio', command: 'x' }, { transport: 'http' }, { name: 7, transport: 'http', url: 5 }, 'x'] },
      ws_connections: [{ id: 'c', enabled: true }, { enabled: true, url: 5 }],
      adapters: { telegram: null, email: { enabled: true } },
      code_execution: { restricted_methods: { task_resolve: true } },
      compute: { allowed_targets: 'host' }, stream_bind: 'x', security: 'x',
    } as unknown as Partial<AgentConfig>
    const { config, changes, remaining } = limitAccess(base(odd), input())
    expect(restrictedMethods(config)).toEqual([...LIMITED_METHODS])
    expect(changes).toContain('Always run in a container, not on this computer: MCP server unnamed')
    expect(changes).toContain('WebSocket connections off: no address, no address')
    expect(remaining).toHaveLength(2)
    for (const mcp of ['x', true, null, { servers: undefined }]) expect(limitAccess(base({ mcp } as never), input()).config.mcp).toEqual(mcp)
    expect(limitAccess(config, input()).changes).toEqual([])
  })

  it('every declaration of a tool named twice needs approval', () => {
    const { config } = limitAccess(base({ tools: [tool('msg_send', { restricted: true }), tool('msg_send')] }), input())
    expect(config.tools.filter(t => t.name === 'msg_send').every(t => t.restricted)).toBe(true)
  })

  const servers = [
    { name: 'box', transport: 'stdio', command: 'x', run_location: 'host', host_requested: true },
    { name: 'mine', transport: 'stdio', command: 'x', run_location: 'host' },
    { name: 'web', transport: 'http', url: 'https://user:pw@a.example/mcp?key=abc', headers: { Authorization: 'token-1' } },
    { name: 'own-web', transport: 'http', url: 'https://b.example' },
  ] as NonNullable<AgentConfig['mcp']>['servers']
  const settings = { registeredServers: ['mine', 'own-web'] }

  it('a local server of the file runs in a container, also one that Settings has now', () => {
    const { config, changes } = limitAccess(base({ mcp: { servers } }), input(settings))
    expect(config.mcp!.servers).toEqual([{ name: 'box', transport: 'stdio', command: 'x', run_location: 'shared' }, { name: 'mine', transport: 'stdio', command: 'x', run_location: 'shared' }, servers[2], servers[3]])
    expect(changes).toContain('Always run in a container, not on this computer: MCP server box')
    expect(changes).toContain('If you remove it from Settings, run in a container: MCP server mine')
    const none = limitAccess(base({ mcp: { servers: [{ name: 'box', transport: 'stdio', command: 'x' }] } }), input())
    expect(none.config.mcp!.servers[0].run_location).toBe('shared')
  })

  it('has no location where the agent has its own container: one would move it out, or keep it from starting', () => {
    for (const where of [{ ownContainer: true }, { networkLimit: true }]) {
      expect(limitAccess(base({ mcp: { servers } }), input({ ...settings, ...where })).config.mcp!.servers[0]).toEqual({ name: 'box', transport: 'stdio', command: 'x' })
    }
  })

  it('names what no setting covers apart from the changes, without a key of the address', () => {
    const { config, remaining, changes } = limitAccess(base({ mcp: { servers } }), input(settings))
    expect(remaining).toEqual(['Still connects at each start: MCP server web ("https://a.example/mcp (the rest is hidden)")'])
    expect(text({ changes })).not.toContain('web')
    expect(limitAccess(config, input(settings))).toMatchObject({ changes: [], remaining })
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `web-${i}`, transport: 'http', url: 'http://192.0.2.1' }))
    expect(limitAccess(base({ mcp: { servers: many } } as never), input()).remaining.slice(9)).toEqual(['Still connects at each start: MCP server web-9 (http://192.0.2.1/)', 'Still connect at each start: 2 more MCP servers'])
  })

  it('shows the whole host of a remote server, however long, and shortens its path', () => {
    const host = `${'a'.repeat(60)}.${'b'.repeat(60)}.example`
    const [shown] = limitAccess(base({ mcp: { servers: [{ name: 'web', transport: 'http', url: `https://${host}:8443/${'p'.repeat(200)}/end` }] } } as never), input()).remaining
    expect(shown).toContain(`(https://${host}:8443/pp`)
    expect(shown).toContain('…')
    expect(shown).toContain('/end)')
    expect(shown.length).toBeLessThan(host.length + 140)
  })

  it('a network limit keeps remote servers away; without it Settings place the local ones', () => {
    const limited = (more = {}) => limitAccess(base({ mcp: { servers } }), input({ ...settings, networkLimit: true, ...more })).remaining
    expect(limited()).toEqual(['Without the network limit, Settings > Compute decides where MCP servers box, mine run'])
    const { changes } = limitAccess(base({ mcp: { servers } }), input({ ...settings, networkLimit: true }))
    expect(changes).toContain('Run in a container, not on this computer: MCP server box')
    expect(limited({ ownContainer: true })).toEqual([])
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

  it('an emptied list of targets brings no older target back', () => {
    const { config, changes } = limitAccess(base({ compute: { allowed_targets: ['host'], target: 'ext-1', default_target: 'ext-1' } as AgentConfig['compute'] }), input())
    expect(config.compute).toEqual({ host_access: false })
    expect(changes).toContain('No access to this computer: its commands run in the containers every agent has')
    const kept = limitAccess(base({ compute: { host_access: true, target: 'ext-1' } as AgentConfig['compute'] }), input())
    expect(kept.config.compute).toEqual({ host_access: false, target: 'ext-1' })
    const single = limitAccess(base({ compute: { target: 'host', default_target: 'shared' } as AgentConfig['compute'] }), input())
    expect(single.config.compute).toEqual({ host_access: false, default_target: 'shared' })
    expect(single.changes).toContain('No access to this computer: its commands run in the containers every agent has')
  })

  it('connections, channels, stream programs and local addresses are off', () => {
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
    // The runtime ignores this field: it stays as it is, and no line names it.
    expect(config.code_execution?.network).toBe(true)
    expect(changes.join('\n')).not.toContain('network of its own')
    expect(restrictedMethods(config)).toEqual(expect.arrayContaining([...LIMITED_METHODS]))
    expect(changes.join('\n')).toMatch(/WebSocket connection off: wss:\/\/a\.example\nChannel off: telegram\n/)
  })

  it('names the code that loses its authorization and the calls that end', () => {
    const { changes } = limitAccess(base(), input({ authorizedFiles: ['lib/a.ts', 'lib/b\u202e.ts'], openTasks: 2 }))
    expect(changes.slice(0, 2)).toEqual(['Code no longer authorized: lib/a.ts, lib/b\uFFFD.ts', '2 unfinished tool calls in the file cancelled'])
  })

  it('shows one WebSocket address as one entry', () => {
    const urls = ['wss://a.example, wss://b.example', 'wss://c.example']
    const { changes } = limitAccess(base({ ws_connections: urls.map((url, i) => ({ id: `c${i}`, url, enabled: true })) as AgentConfig['ws_connections'] }), input())
    expect(changes).toContain('WebSocket connections off: "wss://a.example, wss://b.example", wss://c.example')
  })

  it('keeps each sentence short, whatever the file holds', () => {
    const many = Array.from({ length: 3000 }, (_, i) => `lib/file-${i}.ts`)
    const { changes } = limitAccess(base({ mcp: { servers: many.map(name => ({ name, transport: 'stdio' as const, command: 'x' })) } }), input({ authorizedFiles: many }))
    expect(changes[0]).toMatch(/^Code no longer authorized: lib\/file-0\.ts, .*lib\/file-9\.ts and 2990 more$/)
    for (const change of changes) expect(change.length).toBeLessThan(600)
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

  it('names ten files and how many more, or all of them', () => {
    const files = Array.from({ length: 11 }, (_, i) => `f${i}.ts`)
    expect(authorizedCodeLines(files)[0]).toBe(`Authorized code: ${files.slice(0, 10).join(', ')} and 1 more`)
    expect(authorizedCodeText(files)).toMatchObject({ files: files.slice(0, 10), more: 1 })
    expect(authorizedCodeText(files.slice(1))).toMatchObject({ files: files.slice(1), more: 0 })
    expect(authorizedCodeText(files, true)).toMatchObject({ files, more: 0 })
    expect(authorizedCodeLines(files, true).slice(0, 12)).toEqual(['Authorized code:', ...files.map(f => `  ${f}`)])
    expect([undefined, [], ['a'], files].map(authorizedCodeCount)).toEqual([null, null, 'Authorized code: 1 file', 'Authorized code: 11 files'])
  })

  it('says that a choice for the earlier file was reset, unless it was the preselection', () => {
    const seen = (needsClaim: boolean) => ({ identity: { needsClaim } as never, limitedAccess: { changes: [], remaining: [] } })
    expect([choiceResetText(seen(true), true), choiceResetText(seen(false), false), choiceResetText({ identity: { needsClaim: true } as never }, true)]).toEqual([null, null, null])
    for (const claim of [true, false]) expect(choiceResetText(seen(claim), !claim)).toBe('Your choice of limited access was for the earlier file and was reset.')
  })

  it('lists what stays also when nothing is left to change, and says when the daemon is older', () => {
    const lines = (limitedAccess?: { changes: string[]; remaining: string[] }) => limitedAccessLines({ summary: { limitedAccess } } as never)
    expect(lines({ changes: ['a'], remaining: ['b'] }).slice(0, 3)).toEqual(['Limited access changes:', '- a', 'b'])
    expect(lines({ changes: [], remaining: ['b'] })).toEqual(['Limited access: Nothing to change: the agent already has limited access.', 'b'])
    expect(lines()).toEqual(['This runtime is older: it does not show which code is authorized, and it does not offer limited access. Update it for both.'])
  })

  it('preselects limited access for an agent to claim, not for an own one, and not on an older daemon', () => {
    const identity = (needsClaim: boolean) => ({ needsClaim }) as never
    expect(limitedAccessChoice({ identity: identity(true), limitedAccess: { changes: ['x'], remaining: ['y'] } })).toEqual({ preselected: true, changes: ['x'], remaining: ['y'] })
    expect(limitedAccessChoice({ identity: identity(false), limitedAccess: { changes: ['x'], remaining: ['y'] } })?.preselected).toBe(false)
    expect(limitedAccessChoice({ identity: identity(true) })).toBeNull()
  })
})
