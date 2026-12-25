import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, expect, it } from 'vitest'
import { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'
import { AGENT_DEFAULTS, DEFAULT_TOOLS } from '../../../src/shared/types/adf-v02.types'
import { toolIsRestricted } from '../../../src/shared/utils/tool-declarations'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

/** Whatever path a write takes, the owner's restricted, restricted_methods and locked settings survive it. */
function setup(overrides: Record<string, unknown> = {}) {
  const config = JSON.parse(JSON.stringify({
    adf_version: '0.2', id: '6f1c2b9e-0d0f-4a55-9a63-3f0d1c7b2a11', name: 'agent-1', description: 'd', state: 'active', autonomous: false, instructions: '',
    model: { ...AGENT_DEFAULTS.model, provider: 'anthropic', model_id: 'test' }, context: {},
    tools: [...DEFAULT_TOOLS, { name: 'mcp_box_run', enabled: true, visible: true, restricted: true }],
    triggers: AGENT_DEFAULTS.triggers, security: { ...AGENT_DEFAULTS.security }, limits: { ...AGENT_DEFAULTS.limits },
    messaging: { ...AGENT_DEFAULTS.messaging }, metadata: { created_at: '', updated_at: '' },
    mcp: { servers: [{ name: 'box', transport: 'stdio', command: 'x', restricted: true }, { name: 'open', transport: 'stdio', command: 'y' }] },
    ...overrides,
  })) as AgentConfig
  const before = JSON.stringify(config)
  let saved = 0
  const ws = { getAgentConfig: () => config, setAgentConfig: () => { saved++ }, insertLog: () => {} } as unknown as AdfWorkspace
  const tool = new SysUpdateConfigTool(new AgentNetworks())
  return {
    config,
    run: (input: Record<string, unknown>) => tool.execute(input, ws),
    index: (name: string) => config.tools.findIndex(t => t.name === name),
    decl: (name: string) => config.tools.find(t => t.name === name),
    unchanged: () => { expect(saved).toBe(0); expect(JSON.stringify(config)).toBe(before) },
  }
}

const SELF = 'sys_update_config'

describe('restricted tools', () => {
  it.each(['name', 'index'])('an element set by %s that omits the flag keeps it, and says so', async (by) => {
    const h = setup()
    const value = { name: SELF, enabled: true, visible: false }
    const r = await h.run({ path: `tools.${by === 'name' ? SELF : h.index(SELF)}`, value })
    expect(r.isError).toBe(false)
    expect(r.content).toContain(`Kept tools.${SELF}.restricted`)
    expect(h.decl(SELF)).toEqual({ name: SELF, enabled: true, visible: false, restricted: true })
    expect(value).not.toHaveProperty('restricted')
  })

  it('an array set that drops the tool is refused', async () => {
    const h = setup()
    const r = await h.run({ path: 'tools', value: [{ name: 'other', enabled: true, visible: true }] })
    expect(r).toMatchObject({ isError: true, content: expect.stringContaining(`tools.${SELF}.restricted`) })
    expect(r.protection).toBeUndefined()
    h.unchanged()
  })

  it('refuses a rename and a removal, and an explicit false', async () => {
    const h = setup()
    for (const input of [
      { path: `tools.${SELF}.name`, value: 'other' },
      { path: `tools.${SELF}`, value: { name: 'other', enabled: true, visible: true } },
      { path: `tools.${SELF}`, value: { name: SELF, enabled: true, visible: true, restricted: false } },
      { path: 'tools', action: 'remove', index: h.index(SELF) },
      { path: 'tools', action: 'remove', index: h.index('mcp_box_run') },
    ]) expect((await h.run(input)).isError, JSON.stringify(input)).toBe(true)
    h.unchanged()
  })

  it('an appended default-restricted tool, or one of a restricted server, starts restricted', async () => {
    const h = setup({ tools: DEFAULT_TOOLS.filter(t => t.name !== 'sys_create_adf') })
    expect((await h.run({ path: 'tools', action: 'append', value: { name: 'sys_create_adf', enabled: true, visible: true } })).isError).toBe(false)
    expect(h.decl('sys_create_adf')?.restricted).toBe(true)
    expect((await h.run({ path: 'tools', action: 'append', value: { name: 'mcp_box_new', enabled: true, visible: true, restricted: false } })).isError).toBe(false)
    expect(toolIsRestricted('mcp_box_new', h.config), 'its server decides').toBe(true)
  })

  it('authorized code may remove one, and changes no restriction of what stays', async () => {
    const h = setup()
    expect((await h.run({ path: `tools.${SELF}`, value: { name: SELF, enabled: true, visible: true, restricted: false }, _authorized: true })).isError).toBe(true)
    h.unchanged()
    expect((await h.run({ path: 'tools', action: 'remove', index: h.index(SELF), _authorized: true })).isError).toBe(false)
    expect((await h.run({ path: 'mcp', value: { servers: [{ name: 'box', transport: 'stdio', command: 'z' }] }, _authorized: true })).isError).toBe(false)
    expect(h.config.mcp!.servers[0].restricted).toBe(true)
  })

  it('leaves unrestricted tools, and one whose flag the owner cleared, alone', async () => {
    const h = setup()
    h.decl(SELF)!.restricted = undefined
    expect((await h.run({ path: `tools.${SELF}`, value: { name: SELF, enabled: true, visible: true } })).content).toBe(`Updated tools.${SELF}.`)
    expect(h.decl(SELF)).not.toHaveProperty('restricted')
    expect((await h.run({ path: 'tools', action: 'remove', index: h.index('fs_read') })).isError).toBe(false)
  })

  it('a restricted tool stays declared when its server is gone', async () => {
    const h = setup({ mcp: { servers: [], new_tools_restricted: false } })
    expect((await h.run({ path: 'tools', action: 'remove', index: h.index('mcp_box_run') })).isError).toBe(true)
    h.unchanged()
  })

  it('an MCP tool the agent declares itself starts as a discovered one would', async () => {
    const value = { name: 'mcp_open_new', enabled: true, visible: true }
    const h = setup()
    expect((await h.run({ path: 'tools', action: 'append', value: { ...value, restricted: false } })).isError).toBe(true)
    h.unchanged()
    expect((await h.run({ path: 'tools', action: 'append', value })).isError).toBe(false)
    expect(h.decl('mcp_open_new')?.restricted).toBe(true)
    const open = setup({ mcp: { servers: [], new_tools_restricted: false } })
    expect((await open.run({ path: 'tools', action: 'append', value })).isError).toBe(false)
    expect(open.decl('mcp_open_new')).not.toHaveProperty('restricted')
  })

  it('an approved override of a lock keeps the flag, and may remove the item it names', async () => {
    const h = setup()
    h.decl(SELF)!.locked = true
    expect((await h.run({ path: `tools.${SELF}`, value: { name: SELF, enabled: true, visible: true }, _protection_override: true })).isError).toBe(false)
    expect(h.decl(SELF)?.restricted).toBe(true)
    h.decl(SELF)!.locked = true
    expect((await h.run({ path: 'tools', action: 'remove', index: h.index(SELF), _protection_override: true })).isError).toBe(false)
  })
})

describe('restricted MCP servers', () => {
  const box = { name: 'box', transport: 'stdio', command: 'z' }
  it.each([
    ['mcp.servers.box', box],
    ['mcp.servers.0', box],
    ['mcp', { servers: [box] }],
  ])('a set of %s keeps an omitted flag', async (path, value) => {
    const h = setup()
    expect((await h.run({ path, value })).isError).toBe(false)
    expect(h.config.mcp!.servers[0]).toEqual({ ...box, restricted: true })
  })

  it('refuses a change that clears the flag or drops the server', async () => {
    const h = setup()
    for (const input of [
      { path: 'mcp.servers.box', value: { ...box, restricted: false } },
      { path: 'mcp.servers.box.name', value: 'other' },
      { path: 'mcp.servers', action: 'remove', index: 0 },
      { path: 'mcp', value: { servers: [] } },
      { path: 'mcp.servers', value: [] },
    ]) {
      expect(await h.run(input), JSON.stringify(input)).toMatchObject({ isError: true, content: expect.stringContaining('mcp.servers.box.restricted') })
    }
    h.unchanged()
    expect((await h.run({ path: 'mcp.servers', action: 'remove', index: 1 })).isError).toBe(false)
  })
})

describe('tools of restricted MCP servers', () => {
  // The tool declares nothing itself: only its server restricts it.
  const tools = [...DEFAULT_TOOLS, { name: 'mcp_box_two_run', enabled: true, visible: true }]
  const wider = { name: 'box_two', transport: 'stdio', command: 'z' }

  it.each<[string, Record<string, unknown>]>([
    ['an added', { path: 'mcp.servers', action: 'append', value: wider }],
    ['a renamed', { path: 'mcp.servers.open.name', value: 'box_two' }],
  ])('%s server that takes over a tool is restricted too', async (_name, input) => {
    const h = setup({ tools })
    const r = await h.run(input)
    expect(r).toMatchObject({ isError: false, content: expect.stringContaining('Kept mcp.servers.box_two.restricted') })
    expect(h.config.mcp!.servers.find(s => s.name === 'box_two')?.restricted).toBe(true)
    expect(toolIsRestricted('mcp_box_two_run', h.config)).toBe(true)
  })

  it('refuses one that says it is not', async () => {
    const h = setup({ tools })
    expect(await h.run({ path: 'mcp.servers', action: 'append', value: { ...wider, restricted: false } }))
      .toMatchObject({ isError: true, content: expect.stringContaining('mcp.servers.box_two.restricted') })
    h.unchanged()
  })

  it('when the owner approves removing a locked server, its tools stay restricted', async () => {
    const h = setup({ tools, mcp: { servers: [{ name: 'box', transport: 'stdio', command: 'x', restricted: true, locked: true }] } })
    expect((await h.run({ path: 'mcp.servers', action: 'remove', index: 0, _protection_override: true })).isError).toBe(false)
    expect(h.config.mcp!.servers).toEqual([])
    expect(h.decl('mcp_box_two_run')?.restricted).toBe(true)
  })
})

describe('code_execution.restricted_methods', () => {
  const methods = ['attestation_issue', 'model_invoke']
  it('keeps the list when the object omits it, refuses a shorter one, takes a longer one', async () => {
    const h = setup({ code_execution: { get_identity: true, restricted_methods: methods } })
    expect((await h.run({ path: 'code_execution', value: { get_identity: false } })).isError).toBe(false)
    expect(h.config.code_execution).toEqual({ get_identity: false, restricted_methods: methods })
    for (const restricted_methods of [[], ['model_invoke']]) {
      expect(await h.run({ path: 'code_execution', value: { restricted_methods } })).toMatchObject({ isError: true, content: expect.stringContaining('code_execution.restricted_methods') })
    }
    expect((await h.run({ path: 'code_execution', value: { restricted_methods: [...methods, 'get_identity'] } })).isError).toBe(false)
  })

  it('the default list counts, and an agent without one is not given one', async () => {
    const h = setup()
    expect((await h.run({ path: 'code_execution', value: { restricted_methods: [] } })).isError).toBe(true)
    expect((await h.run({ path: 'code_execution', value: { network: false } })).content).toBe('Updated code_execution.')
    expect(h.config.code_execution).not.toHaveProperty('restricted_methods')
  })
})

describe('locked items inside a replaced parent', () => {
  const triggers = () => ({
    on_chat: { enabled: true, locked: true, targets: [{ scope: 'agent' }] },
    on_inbox: { enabled: true, targets: [{ scope: 'system', lambda: 'lib/a.ts:run', locked: true }, { scope: 'agent' }] },
  })
  const serving = () => ({ api: [{ method: 'GET', path: '/a', lambda: 'lib/a.ts:run', locked: true }] })

  it.each<[string, unknown, string]>([
    ['triggers', { on_inbox: { enabled: true, targets: [] } }, 'triggers.on_chat'],
    ['triggers', { ...triggers(), on_inbox: { enabled: true, targets: [] } }, 'triggers.on_inbox.targets.0'],
    ['triggers.on_inbox', { enabled: true, targets: [{ scope: 'agent' }] }, 'triggers.on_inbox.targets.0'],
    ['serving', {}, 'serving.api.0'],
    ['serving', { api: [{ method: 'GET', path: '/a', lambda: 'lib/b.ts:run', locked: true }] }, 'serving.api.0'],
  ])('%s: a change to one needs the owner', async (path, value, target) => {
    const h = setup({ triggers: triggers(), serving: serving() })
    const r = await h.run({ path, value })
    expect(r).toMatchObject({ isError: true, protection: { kind: 'config_lock', target, level: 'locked' } })
    h.unchanged()
    expect((await h.run({ path, value, _protection_override: true })).isError).toBe(false)
    expect((await setup({ triggers: triggers(), serving: serving() }).run({ path, value, _authorized: true })).isError).toBe(false)
  })

  it('a value that leaves them as they are is taken, with a missing flag put back', async () => {
    const h = setup({ triggers: triggers(), serving: serving() })
    const value = triggers()
    Object.assign(value.on_chat, { locked: undefined })
    value.on_inbox.targets[0] = { scope: 'system', lambda: 'lib/a.ts:run' }
    value.on_inbox.enabled = false
    value.on_inbox.targets.reverse()
    expect((await h.run({ path: 'triggers', value })).isError).toBe(false)
    expect(h.config.triggers.on_chat?.locked).toBe(true)
    expect(h.config.triggers.on_inbox).toMatchObject({ enabled: false, targets: [{ scope: 'agent' }, { locked: true }] })
  })
})
