import { describe, expect, it } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/shared/constants/adf-defaults'
import { POLICY_DEFAULTS } from '../../src/shared/utils/compute-policy'
import type { AgentConfig } from '../../src/main/tui/api/types'
import {
  buildToolRows, contextTokens, filterToolRows, hasHostAccess, mainThreshold, parseThreshold, setHostAccess, setInboxMode,
  setMainThreshold, setReceive, setSendMode, settingRows, toggleGroup, toggleSectionLock, toggleServerRestricted, toggleToolEnabled, toggleToolLock,
  toggleToolRestricted, toggleToolVisible, type GroupRow, type ToolRow, INSTRUCTIONS_LOCK_KEYS, parseMediaLimit, setRequestMediaLimit,
} from '../../src/main/tui/views/inspect/settings-model'

const world = { settings: { hostAccessEnabled: true }, policy: POLICY_DEFAULTS }

function config(patch: Partial<AgentConfig> = {}): AgentConfig {
  const base = JSON.parse(JSON.stringify(DEFAULT_AGENT_CONFIG)) as AgentConfig
  return { ...base, id: '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f', name: 'agent-1', handle: 'agent-1', ...patch }
}

const ok = <T extends { ok: boolean }>(r: T) => { if (!r.ok) throw new Error(`expected ok: ${JSON.stringify(r)}`); return r as Extract<T, { ok: true }> }
const tool = (c: AgentConfig, name: string) => c.tools.find(t => t.name === name)!
/** No on_inbox trigger, no inbox mode: Studio greys out the Inbox group only (Messaging stays editable). */
const blocked = (c: AgentConfig): AgentConfig => ({ ...c, triggers: { ...(c.triggers as object), on_inbox: { enabled: false, targets: [] } } as never, messaging: { ...(c.messaging ?? { receive: true, mode: 'respond_only' }), inbox_mode: false } })

describe('settings model: tools', () => {
  it('groups tools like Studio, with MCP servers and an Other group', () => {
    const c = config({
      mcp: { servers: [{ name: 'github', transport: 'stdio', available_tools: [{ name: 'search', description: 'Search issues' }] }] } as unknown as AgentConfig['mcp'],
    })
    c.tools.push({ name: 'mcp_github_search', enabled: true, visible: true, restricted: true })
    const rows = buildToolRows(c)
    const groups = rows.filter((r): r is GroupRow => r.kind === 'group').map(r => r.label)
    expect(groups.slice(0, 3)).toEqual(['ADF Shell', 'Filesystem', 'System'])
    expect(groups).toContain('Other') // chat_info
    expect(groups.at(-1)).toBe('MCP github')
    const mcp = rows.find((r): r is ToolRow => r.kind === 'tool' && r.name === 'mcp_github_search')!
    expect(mcp).toMatchObject({ label: 'search', mcpServer: 'github', restricted: true, description: 'Search issues' })
    // Messaging is never blocked by the on_inbox trigger (owner decision); Inbox follows inbox mode.
    const blockedRows = buildToolRows(blocked(c))
    const messaging = blockedRows.find((r): r is GroupRow => r.kind === 'group' && r.id === 'messaging')
    expect(messaging?.blocked).toBeUndefined()
    const inbox = blockedRows.find((r): r is GroupRow => r.kind === 'group' && r.id === 'inbox')
    expect(inbox?.blocked ?? '').toMatch(/inbox mode/)
    // A catalog tool the config does not declare shows up disabled.
    const withCatalog = buildToolRows(c, [{ name: 'brand_new', enabled: false, visible: false, restricted: false, locked: false, source: 'builtin', description: 'New tool', schema: {}, restrictions: { restricted: false, locked: false } }])
    expect(withCatalog.find(r => r.kind === 'tool' && r.name === 'brand_new')).toMatchObject({ enabled: false, description: 'New tool' })
  })

  it('filters by name and keeps the group header', () => {
    const rows = filterToolRows(buildToolRows(config()), 'fs_del')
    expect(rows.map(r => (r.kind === 'group' ? `#${r.label}` : r.name))).toEqual(['#Filesystem', 'fs_delete'])
    expect(filterToolRows(buildToolRows(config()), 'timers').filter(r => r.kind === 'tool')).toHaveLength(3)
  })

  it('toggles like Studio: enabling shows it, locks block enable/show, turn tools have no approval', () => {
    const c = config()
    const enabled = ok(toggleToolEnabled(c, 'fs_delete'))
    expect(tool(enabled.config, 'fs_delete')).toMatchObject({ enabled: true, visible: true })
    expect(enabled.message).toBe('fs_delete enabled')
    const hidden = ok(toggleToolVisible(enabled.config, 'fs_delete'))
    expect(tool(hidden.config, 'fs_delete').visible).toBe(false)
    expect(toggleToolVisible(c, 'fs_delete')).toMatchObject({ ok: false, error: expect.stringMatching(/enable it first/) })
    const locked = ok(toggleToolLock(c, 'fs_read'))
    expect(tool(locked.config, 'fs_read').locked).toBe(true)
    expect(toggleToolEnabled(locked.config, 'fs_read')).toMatchObject({ ok: false, error: expect.stringMatching(/locked/) })
    // A locked built-in may still be gated (Studio), and unlocking clears the flag.
    expect(tool(ok(toggleToolRestricted(locked.config, 'fs_read')).config, 'fs_read').restricted).toBe(true)
    expect(tool(ok(toggleToolLock(locked.config, 'fs_read')).config, 'fs_read').locked).toBeUndefined()
    expect(toggleToolRestricted(c, 'say')).toMatchObject({ ok: false })
    const gated = ok(toggleToolRestricted(c, 'fs_write'))
    expect(tool(gated.config, 'fs_write').restricted).toBe(true)
    expect(tool(ok(toggleToolRestricted(gated.config, 'fs_write')).config, 'fs_write').restricted).toBeUndefined()
    // Only the named tool changes.
    const before = c.tools.filter(t => t.name !== 'fs_delete')
    expect(enabled.config.tools.filter(t => t.name !== 'fs_delete')).toEqual(before)
  })

  it('refuses enable/show in a blocked group and locks on MCP tools', () => {
    const c = blocked(config())
    expect(toggleToolEnabled(c, 'msg_list')).toMatchObject({ ok: false, error: expect.stringMatching(/needs inbox mode/) })
    c.mcp = { servers: [{ name: 'gh', transport: 'stdio', available_tools: [{ name: 'x' }] }] } as unknown as AgentConfig['mcp']
    c.tools.push({ name: 'mcp_gh_x', enabled: true, visible: true, locked: true })
    expect(toggleToolRestricted(c, 'mcp_gh_x')).toMatchObject({ ok: false })
    expect(toggleToolLock(c, 'mcp_gh_x')).toMatchObject({ ok: false })
  })

  describe('an MCP server that needs approval as a whole', () => {
    const agent = () => {
      const c = config({ mcp: { servers: [
        { name: 'gh', transport: 'stdio', restricted: true, available_tools: [{ name: 'x' }, { name: 'y' }] }, { name: 'other', transport: 'stdio' },
      ] } as unknown as AgentConfig['mcp'] })
      c.tools.push({ name: 'mcp_gh_x', enabled: true, visible: true }, { name: 'mcp_gh_y', enabled: true, visible: true, restricted: true })
      return c
    }
    const flags = (c: AgentConfig) => [c.mcp!.servers[0].restricted, tool(c, 'mcp_gh_x').restricted, tool(c, 'mcp_gh_y').restricted]

    it('shows each of its tools as needing approval, and why', () => {
      const rows = buildToolRows(agent())
      expect(rows.find(r => r.kind === 'group' && r.mcpServer === 'gh')).toMatchObject({ restricted: 'all', serverRestricted: true, restrictedBy: 'gh' })
      expect(rows.find(r => r.kind === 'tool' && r.name === 'mcp_gh_x')).toMatchObject({ restricted: true, restrictedBy: 'gh' })
      expect(rows.find(r => r.kind === 'tool' && r.name === 'fs_read')).toMatchObject({ restricted: false, restrictedBy: undefined })
    })

    it('a tool of it is not said to be free: the change belongs on the server', () => {
      expect(toggleToolRestricted(agent(), 'mcp_gh_y')).toEqual({ ok: false, error: 'mcp_gh_y needs approval because MCP server gh does: press s to change that' })
    })

    it('s switches the server alone and says which tools still ask', () => {
      const off = ok(toggleServerRestricted(agent(), 'gh'))
      expect(flags(off.config)).toEqual([undefined, undefined, true])
      expect(off.message).toBe('MCP server gh no longer needs approval as a whole; 1 of its tools still does (see /tools in the terminal app)')
      const on = ok(toggleServerRestricted(off.config, 'gh'))
      expect(flags(on.config)).toEqual([true, undefined, true])
      expect(on.message).toBe('MCP server gh needs approval as a whole: each call of its tools waits for you')
      expect(toggleServerRestricted(agent(), undefined)).toMatchObject({ ok: false })
    })

    it('r on the group lifts the server and its tools, also when each tool is locked', () => {
      const off = ok(toggleGroup(agent(), 'mcp:gh', 'restricted'))
      expect(flags(off.config)).toEqual([undefined, undefined, undefined])
      expect(off.message).toBe('MCP gh: 2 tools and the server no longer need approval')
      expect(flags(ok(toggleGroup(off.config, 'mcp:gh', 'restricted')).config)).toEqual([undefined, true, true])
      const locked = agent()
      locked.tools = locked.tools.map(t => ({ ...t, locked: true }))
      expect(flags(ok(toggleGroup(locked, 'mcp:gh', 'restricted')).config)).toEqual([undefined, undefined, true])
    })
  })

  it('an MCP server that needs approval covers a server whose name extends its own', () => {
    const c = config({ mcp: { servers: [{ name: 'gh', transport: 'stdio', restricted: true }, { name: 'gh_a', transport: 'stdio', available_tools: [{ name: 'x' }] }] } as unknown as AgentConfig['mcp'] })
    c.tools.push({ name: 'mcp_gh_a_x', enabled: true, visible: true })
    const group = (of: AgentConfig) => buildToolRows(of).find(r => r.kind === 'group' && r.mcpServer === 'gh_a')
    expect(group(c)).toMatchObject({ restricted: 'all', serverRestricted: false, restrictedBy: 'gh' })
    expect(toggleGroup(c, 'mcp:gh_a', 'restricted')).toEqual({ ok: false, error: 'MCP gh_a needs approval because MCP server gh does (s on one of its tools changes that)' })
    const both = ok(toggleServerRestricted(c, 'gh_a')).config
    expect(ok(toggleGroup(both, 'mcp:gh_a', 'restricted')).message).toBe('MCP gh_a: 0 tools no longer need approval, the others still do because MCP server gh does (s on one of its tools changes that)')
    expect(group(ok(toggleServerRestricted(c, 'gh')).config)).toMatchObject({ restricted: 'none', restrictedBy: undefined })
  })

  it('Messaging stays editable with the On inbox message trigger off (owner decision)', () => {
    const c = blocked(config())
    const before = c.tools.find(t => t.name === 'msg_send')?.enabled ?? false
    const toggled = ok(toggleToolEnabled(c, 'msg_send'))
    expect(tool(toggled.config, 'msg_send').enabled).toBe(!before)
    expect(toggleGroup(c, 'messaging', 'enabled')).toMatchObject({ ok: true })
  })

  it('bulk-toggles a group, skipping locked tools', () => {
    const c = config()
    c.tools = c.tools.map(t => (t.name === 'fs_read' ? { ...t, locked: true } : t))
    const off = ok(toggleGroup(c, 'fs', 'enabled'))
    // fs_delete was off (mixed) → the eligible ones all turn on.
    expect(['fs_write', 'fs_list', 'fs_delete'].map(n => tool(off.config, n).enabled)).toEqual([true, true, true])
    expect(tool(off.config, 'fs_read')).toEqual(tool(c, 'fs_read'))
    expect(off.message).toMatch(/3 tools enabled \(locked ones skipped\)/)
    const gated = ok(toggleGroup(off.config, 'fs', 'restricted'))
    expect(['fs_write', 'fs_list', 'fs_delete'].every(n => tool(gated.config, n).restricted)).toBe(true)
    expect(toggleGroup(c, 'turn', 'restricted')).toMatchObject({ ok: false })
    expect(toggleGroup(blocked(c), 'inbox', 'enabled')).toMatchObject({ ok: false, error: expect.stringMatching(/inbox mode/) })
  })
})

describe('settings model: compaction, messaging, host, locks', () => {
  it('parses thresholds like the schema: positive whole tokens, empty = default', () => {
    expect(parseThreshold('80000')).toEqual({ ok: true, value: 80000 })
    expect(parseThreshold('80k')).toEqual({ ok: true, value: 80000 })
    expect(parseThreshold('1.5m')).toEqual({ ok: true, value: 1_500_000 })
    expect(parseThreshold('120,000')).toEqual({ ok: true, value: 120000 })
    expect(parseThreshold('')).toEqual({ ok: true, value: null })
    expect(parseThreshold('default')).toEqual({ ok: true, value: null })
    expect(parseThreshold('0')).toEqual({ ok: true, value: null })
    expect(parseThreshold('-5').ok).toBe(false)
    expect(parseThreshold('12.5').ok).toBe(false)
    expect(parseThreshold('lots').ok).toBe(false)
    // A typo far past any context window (e.g. 80000 + 80k typed together) is refused.
    expect(parseThreshold('8000080k').ok).toBe(false)
    expect(parseThreshold('10m')).toEqual({ ok: true, value: 10_000_000 })
  })

  it('sets and clears main’s threshold without touching the rest of context', () => {
    const c = config()
    expect(mainThreshold(c)).toEqual({ value: 100_000, source: 'default' })
    const set = ok(setMainThreshold(c, 80_000))
    expect(set.config.context?.compact_threshold).toBe(80_000)
    expect(set.config.context?.dynamic_instructions).toEqual(c.context?.dynamic_instructions)
    expect(mainThreshold(set.config)).toEqual({ value: 80_000, source: 'context' })
    const cleared = ok(setMainThreshold(set.config, null))
    expect('compact_threshold' in (cleared.config.context ?? {})).toBe(false)
  })

  it('reads context in use from the newest entry with token usage', () => {
    expect(contextTokens([
      { seq: 1, role: 'assistant', content_json: [], created_at: 1, tokens: { input: 1000, cache_read: 500 } },
      { seq: 2, role: 'user', content_json: [], created_at: 2 },
    ] as never)).toBe(1500)
    expect(contextTokens([])).toBeNull()
  })

  it('messaging switches the messaging / inbox tools with it (Studio)', () => {
    const on = ok(setReceive(config(), true))
    expect(on.config.messaging?.receive).toBe(true)
    const inbox = ok(setInboxMode(on.config, true))
    expect(['msg_list', 'msg_read', 'msg_update'].every(n => tool(inbox.config, n).enabled && tool(inbox.config, n).visible)).toBe(true)
    const listen = ok(setSendMode(inbox.config, 'listen_only'))
    expect(tool(listen.config, 'msg_send').enabled).toBe(false)
    expect(tool(listen.config, 'agent_discover').enabled).toBe(false)
    const off = ok(setReceive(listen.config, false))
    expect(['msg_send', 'agent_discover', 'msg_list', 'msg_read', 'msg_update'].some(n => tool(off.config, n).enabled)).toBe(false)
    expect(setInboxMode(config({ messaging: { receive: false, mode: 'respond_only' } } as never), true).ok).toBe(false)
  })

  it('host access adds / removes the host compute target and keeps a default', () => {
    const c = config({ compute: { enabled: false } } as never)
    expect(hasHostAccess(c)).toBe(false)
    const inherited = ok(setHostAccess(c, true, world))
    expect(inherited.config.compute).toEqual({ enabled: false, host_access: true })
    const on = ok(setHostAccess(config({ compute: { enabled: false, allowed_targets: ['shared'] } } as never), true, world))
    expect(on.config.compute).toMatchObject({ host_access: true, allowed_targets: ['shared', 'host'], default_target: 'shared' })
    const off = ok(setHostAccess(on.config, false, world))
    expect(off.config.compute).toMatchObject({ host_access: false, allowed_targets: ['shared'] })
    expect(setHostAccess(config({ compute: { enabled: false, allowed_targets: ['host'], default_target: 'host' } } as never), false, world).ok).toBe(false)
  })

  it('host access never makes the host the default by itself, and names a default that moves', () => {
    const set = (compute: object, on: boolean) => setHostAccess(config({ compute: { enabled: false, ...compute } } as never), on, world)
    // An unknown saved default: the first other target, and the owner reads so.
    const unknown = ok(set({ host_access: true, allowed_targets: ['host', 'shared', 'gone'], default_target: 'removed' }, false))
    expect(unknown.config.compute).toMatchObject({ allowed_targets: ['shared', 'gone'], default_target: 'shared' })
    const turnedOn = set({ allowed_targets: ['shared'], default_target: 'host' }, true)
    expect(ok(turnedOn).config.compute).toMatchObject({ allowed_targets: ['shared', 'host'], default_target: 'shared' })
    expect(turnedOn).toMatchObject({ moves: expect.stringContaining('agent-1: from no target (they fail now) to the shared container') })
    expect(set({ host_access: true, allowed_targets: ['host', 'shared'], default_target: 'host' }, false)).toMatchObject({ moves: expect.stringContaining('agent-1: from the host to the shared container') })
    // Nothing moves: nothing to read.
    expect(set({ allowed_targets: ['shared'] }, true)).not.toHaveProperty('moves')
    // The host stays only where the owner had put it.
    expect(ok(set({ host_access: false, allowed_targets: ['host', 'shared'], default_target: 'host' }, true)).config.compute?.default_target).toBe('host')
  })

  it('section locks cover every key a section writes', () => {
    const locked = ok(toggleSectionLock(config(), INSTRUCTIONS_LOCK_KEYS, 'Instructions'))
    expect(locked.config.locked_fields).toEqual(expect.arrayContaining(INSTRUCTIONS_LOCK_KEYS))
    expect(settingRows(locked.config).find(r => r.id === 'instructions')?.locked).toBe(true)
    const unlocked = ok(toggleSectionLock(locked.config, INSTRUCTIONS_LOCK_KEYS, 'Instructions'))
    expect(unlocked.config.locked_fields ?? []).toEqual([])
  })

  it('lists the Settings rows; messaging details only while receiving', () => {
    const ids = settingRows(config({ messaging: { receive: false, mode: 'respond_only' } } as never)).map(r => r.id)
    expect(ids).toEqual(['instructions', 'tools', 'compaction', 'media', 'autonomous', 'autostart', 'receive', 'host'])
    const rows = settingRows(config({ messaging: { receive: true, mode: 'proactive', visibility: 'lan' }, instructions: 'Be brief.\nCite files.' } as never), { context: { main: 25_000 } })
    expect(rows.map(r => r.id)).toContain('visibility')
    expect(rows.find(r => r.id === 'visibility')).toMatchObject({ value: 'lan', warn: true })
    expect(rows.find(r => r.id === 'instructions')).toMatchObject({ value: '2 lines, 21 chars', hint: '“Be brief.”' })
    expect(rows.find(r => r.id === 'compaction')?.value).toBe('main at 100k (default) · in use 25k (25%)')
    const set = ok(setMainThreshold(config(), 80_000)).config
    const local = settingRows(set, { context: { main: 12_000 }, thresholds: { main: { value: 24_000, loweredFrom: 80_000 } } })
    expect(local.find(r => r.id === 'compaction')?.value).toBe('main at 24k (80k is too much for the model’s context) · in use 12k (50%)')
  })
})

describe('request media limit (Media row, /media)', () => {
  it('shows the default when unset and the override when set; context fields are kept', () => {
    const row = settingRows(config()).find(r => r.id === 'media')!
    expect(row.value).toBe('20 files, 20 MB per request (default)')
    const set = ok(setRequestMediaLimit(config(), { files: 1_000_000, mb: 4096 }))
    expect(set.config.context).toMatchObject({ max_request_media_files: 1_000_000, max_request_media_mb: 4096 })
    expect(settingRows(set.config).find(r => r.id === 'media')!.value).toBe('1000000 files, 4096 MB per request')
    const cleared = ok(setRequestMediaLimit(set.config, null))
    expect(cleared.config.context?.max_request_media_files).toBeUndefined()
    expect(cleared.config.context?.compact_threshold).toEqual(set.config.context?.compact_threshold)
  })

  it('parses positive whole numbers or default, and refuses the rest', () => {
    expect(parseMediaLimit(['40', '64'])).toEqual({ ok: true, value: { files: 40, mb: 64 } })
    expect(parseMediaLimit(['default'])).toEqual({ ok: true, value: null })
    for (const bad of [['0', '20'], ['20', '-1'], ['1.5', '2'], ['20']]) expect(parseMediaLimit(bad).ok).toBe(false)
  })
})
