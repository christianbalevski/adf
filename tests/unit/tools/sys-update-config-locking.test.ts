import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { ExecutionTarget } from '../../../src/shared/types/compute.types'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AGENT_DEFAULTS, DEFAULT_TOOLS } from '../../../src/shared/types/adf-v02.types'
import { loadComputePolicy } from '../../../src/main/services/compute-policy'
import { shouldContainerize } from '../../../src/main/services/container-routing'

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    adf_version: '0.2',
    id: 'test-agent',
    name: 'Test',
    description: 'test',
    state: 'active',
    autonomous: false,
    instructions: '',
    model: { ...AGENT_DEFAULTS.model, provider: 'anthropic', model_id: 'test' },
    context: {},
    tools: [...DEFAULT_TOOLS],
    triggers: JSON.parse(JSON.stringify(AGENT_DEFAULTS.triggers)),
    security: { ...AGENT_DEFAULTS.security },
    limits: { ...AGENT_DEFAULTS.limits },
    messaging: { ...AGENT_DEFAULTS.messaging },
    metadata: { created_at: '', updated_at: '' },
    ...overrides
  } as AgentConfig
}

function mockWorkspace(config: AgentConfig): AdfWorkspace {
  return {
    getAgentConfig: () => config,
    setAgentConfig: (c: AgentConfig) => { Object.assign(config, c) }
  } as unknown as AdfWorkspace
}

describe('sys_update_config (path-based)', () => {
  let tool: SysUpdateConfigTool

  beforeEach(() => {
    tool = new SysUpdateConfigTool(new AgentNetworks())
  })

  // =========================================================================
  // Self-protection: path segments cannot be "locked" or "locked_fields"
  // =========================================================================

  describe('self-protection', () => {
    it('rejects path targeting locked property', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'triggers.on_chat.locked', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('Cannot modify locking configuration')
    })

    it('rejects path targeting locked_fields', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'locked_fields', value: [] }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('Cannot modify locking configuration')
    })

    it('rejects nested locked path segment', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'triggers.on_inbox.targets.0.locked', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('Cannot modify locking configuration')
    })

    it('allows values containing the word "locked"', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'description', value: 'This agent manages locked doors' }, ws)
      expect(result.isError).toBe(false)
      expect(config.description).toBe('This agent manages locked doors')
    })
  })

  // =========================================================================
  // Deny list: immutable fields
  // =========================================================================

  describe('deny list', () => {
    it('rejects adf_version', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'adf_version', value: '0.3' }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'adf_version' cannot be modified")
    })

    it('rejects id', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'id', value: 'new-id' }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'id' cannot be modified")
    })

    it('rejects metadata', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'metadata.created_at', value: '2025-01-01' }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'metadata' cannot be modified")
    })

    it('rejects providers', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'providers', value: [] }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'providers' cannot be modified")
    })

    it('allows non-denied fields', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'description', value: 'new desc' }, ws)
      expect(result.isError).toBe(false)
      expect(config.description).toBe('new desc')
    })
  })

  // =========================================================================
  // locked_fields — section lock
  // =========================================================================

  describe('locked_fields (section lock)', () => {
    it('rejects field update to section in locked_fields', async () => {
      const config = makeConfig({ locked_fields: ['model'] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'model.temperature', value: 0.5 }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'model' is locked")
    })

    it('rejects field update to primitive in locked_fields', async () => {
      const config = makeConfig({ locked_fields: ['description'] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'description', value: 'new desc' }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'description' is locked")
    })

    it('allows field update to unlocked section', async () => {
      const config = makeConfig({ locked_fields: ['security'] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'model.temperature', value: 0.5 }, ws)
      expect(result.isError).toBe(false)
      expect(config.model.temperature).toBe(0.5)
    })

    it('rejects trigger path when triggers is locked', async () => {
      const config = makeConfig({ locked_fields: ['triggers'] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_chat.targets',
        action: 'append',
        value: { scope: 'agent' }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'triggers' is locked")
    })

    it('rejects trigger enable/disable when triggers is locked', async () => {
      const config = makeConfig({ locked_fields: ['triggers'] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'triggers.on_chat.enabled', value: false }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'triggers' is locked")
    })

    it('rejects serving field when serving is locked', async () => {
      const config = makeConfig({ locked_fields: ['serving'] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'serving.shared.enabled', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("'serving' is locked")
    })

    it('lets authorized code update locked table protections', async () => {
      const config = makeConfig({
        locked_fields: ['security.table_protections'],
        security: {
          ...AGENT_DEFAULTS.security,
          table_protections: { local_votes: 'append_only' }
        }
      })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'security.table_protections.local_votes',
        value: 'authorized',
        _authorized: true
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.security.table_protections?.local_votes).toBe('authorized')
    })
  })

  // =========================================================================
  // Trigger-level lock
  // =========================================================================

  describe('trigger-level lock', () => {
    it('rejects enable/disable of locked trigger', async () => {
      const config = makeConfig()
      config.triggers.on_chat = { enabled: true, locked: true, targets: [{ scope: 'agent' }] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'triggers.on_chat.enabled', value: false }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked')
    })

    it('rejects appending target to locked trigger', async () => {
      const config = makeConfig()
      config.triggers.on_chat = { enabled: true, locked: true, targets: [{ scope: 'agent' }] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_chat.targets',
        action: 'append',
        value: { scope: 'agent' }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked')
    })

    it('allows action on unlocked trigger', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = { enabled: true, targets: [{ scope: 'agent', interval_ms: 30000 }] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'append',
        value: { scope: 'agent' }
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.triggers.on_inbox!.targets).toHaveLength(2)
    })
  })

  // =========================================================================
  // Target-level lock
  // =========================================================================

  describe('target-level lock', () => {
    it('rejects removing a locked target', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = {
        enabled: true,
        targets: [
          { scope: 'system', lambda: 'lib/router.ts:onMessage', locked: true },
          { scope: 'agent' }
        ]
      }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'remove',
        index: 0
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked')
    })

    it('allows removing an unlocked target when others are locked', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = {
        enabled: true,
        targets: [
          { scope: 'system', lambda: 'lib/router.ts:onMessage', locked: true },
          { scope: 'agent' }
        ]
      }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'remove',
        index: 1
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.triggers.on_inbox!.targets).toHaveLength(1)
    })

    it('rejects replacing targets array when locked targets exist', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = {
        enabled: true,
        targets: [{ scope: 'system', lambda: 'lib/router.ts:onMessage', locked: true }]
      }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        value: [{ scope: 'agent' }]
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked element')
    })

    it('allows appending target when locked targets exist', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = {
        enabled: true,
        targets: [{ scope: 'system', lambda: 'lib/router.ts:onMessage', locked: true }]
      }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'append',
        value: { scope: 'agent' }
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.triggers.on_inbox!.targets).toHaveLength(2)
    })

    it('rejects setting a locked target by index', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = {
        enabled: true,
        targets: [
          { scope: 'system', lambda: 'lib/router.ts:onMessage', locked: true },
          { scope: 'agent' }
        ]
      }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets.0',
        value: { scope: 'agent' }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked')
    })
  })

  // =========================================================================
  // Route-level lock
  // =========================================================================

  describe('route-level lock', () => {
    it('rejects removing a locked route', async () => {
      const config = makeConfig({
        serving: {
          api: [
            { method: 'GET', path: '/api/inbox', lambda: 'lib/api.ts:listInbox', locked: true },
            { method: 'GET', path: '/api/stats', lambda: 'lib/api.ts:getStats' }
          ]
        }
      })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'serving.api', action: 'remove', index: 0 }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked')
    })

    it('allows removing an unlocked route when others are locked', async () => {
      const config = makeConfig({
        serving: {
          api: [
            { method: 'GET', path: '/api/inbox', lambda: 'lib/api.ts:listInbox', locked: true },
            { method: 'GET', path: '/api/stats', lambda: 'lib/api.ts:getStats' }
          ]
        }
      })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'serving.api', action: 'remove', index: 1 }, ws)
      expect(result.isError).toBe(false)
      expect(config.serving!.api).toHaveLength(1)
    })

    it('rejects replacing routes array when locked routes exist', async () => {
      const config = makeConfig({
        serving: {
          api: [{ method: 'GET', path: '/api/inbox', lambda: 'lib/api.ts:listInbox', locked: true }]
        }
      })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api',
        value: [{ method: 'GET', path: '/api/new', lambda: 'lib/api.ts:newRoute' }]
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked element')
    })

    it('allows appending route when locked routes exist', async () => {
      const config = makeConfig({
        serving: {
          api: [{ method: 'GET', path: '/api/inbox', lambda: 'lib/api.ts:listInbox', locked: true }]
        }
      })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api',
        action: 'append',
        value: { method: 'GET', path: '/api/stats', lambda: 'lib/api.ts:getStats' }
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.serving!.api).toHaveLength(2)
    })
  })

  // =========================================================================
  // Tool-level lock
  // =========================================================================

  describe('tool-level lock', () => {
    it('rejects setting a locked tool by index', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: true, locked: true },
        { name: 'fs_write', enabled: true, visible: true }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'tools.0',
        value: { name: 'fs_read', enabled: false, visible: false }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked')
    })

    it('rejects removing a locked tool', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: true, locked: true },
        { name: 'fs_write', enabled: true, visible: true }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'tools', action: 'remove', index: 0 }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked')
    })

    it('allows appending a tool', async () => {
      const config = makeConfig()
      const initialLen = config.tools.length
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'tools',
        action: 'append',
        value: { name: 'mcp_demo_search', enabled: true, visible: true }
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.tools).toHaveLength(initialLen + 1)
      expect(config.tools[config.tools.length - 1].name).toBe('mcp_demo_search')
    })
  })

  // =========================================================================
  // Declaration integrity — no shadowing duplicates, no self-de-restriction
  // =========================================================================

  describe('declaration integrity', () => {
    it('rejects appending a duplicate tool declaration', async () => {
      const config = makeConfig()
      const initialLen = config.tools.length
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'tools',
        action: 'append',
        value: { name: 'sys_update_config', enabled: true, visible: true }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('already exists')
      expect(config.tools).toHaveLength(initialLen)
    })

    it('rejects a fresh declaration that de-restricts a restricted tool', async () => {
      const config = makeConfig()
      config.tools = config.tools.filter(t => t.name !== 'sys_update_config')
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'tools',
        action: 'append',
        value: { name: 'sys_update_config', enabled: true, visible: true, restricted: false }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('tools.sys_update_config.restricted')
      expect(config.tools.some(t => t.name === 'sys_update_config')).toBe(false)
    })

    it('rejects replacing a tool declaration with an unlocked copy', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: true, locked: true },
        { name: 'fs_write', enabled: true, visible: true }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'tools.1',
        value: { name: 'fs_read', enabled: true, visible: true, locked: false }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('already exists')
    })

    it('rejects appending a duplicate serving route', async () => {
      const config = makeConfig({
        serving: { api: [{ method: 'GET', path: '/api/stats', lambda: 'lib/api.ts:getStats' }] }
      })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api',
        action: 'append',
        value: { method: 'POST', path: '/api/other', lambda: 'lib/api.ts:other' }
      }, ws)
      // Routes have no name/id, so the duplicate rule does not apply to them
      expect(result.isError).toBe(false)
      expect(config.serving!.api).toHaveLength(2)
    })
  })

  // =========================================================================
  // Guard-system config is hard-denied (no HIL, no override)
  // =========================================================================

  describe('guard-system hard deny', () => {
    const guardPaths = [
      'security.require_middleware_authorization',
      'security.fetch_middleware',
      'security.middleware.inbox'
    ]

    for (const guardPath of guardPaths) {
      it(`hard-denies ${guardPath} with no protection denial`, async () => {
        const config = makeConfig()
        const ws = mockWorkspace(config)
        const result = await tool.execute({ path: guardPath, value: false }, ws)
        expect(result.isError).toBe(true)
        expect(result.content).toContain('guard-system setting')
        expect(result.protection).toBeUndefined()
      })
    }

    it('hard-denies wholesale replacement of security', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'security', value: { level: 0 } }, ws)
      expect(result.isError).toBe(true)
      expect(result.protection).toBeUndefined()
    })

    it('still allows non-guard security fields', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'security.level', value: 2 }, ws)
      expect(result.isError).toBe(false)
      expect(config.security.level).toBe(2)
    })

    it('leaves ordinary capability toggles HIL-gated, not hard-denied', async () => {
      const config = makeConfig({ locked_fields: ['code_execution'] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'code_execution.network', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.protection).toBeDefined()
    })

    // allow_local_fetch and the stream_bind gates are NOT guards: they are
    // locked in CODE (DEFAULT_LOCKED_PATHS in sys-update-config.tool.ts), not
    // via per-agent locked_fields data. A write is a lock violation the owner
    // can override one-time — never a guard-system hard error. Regression
    // coverage: this must hold even for an EXISTING agent whose locked_fields
    // is empty (the actual da73da6 vuln — pre-fix, an agent with no stored
    // locks could freely flip these with no approval at all).
    it('treats allow_local_fetch as locked via the code default, even with empty locked_fields', async () => {
      const config = makeConfig({ locked_fields: [] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'security.allow_local_fetch', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).not.toContain('guard-system setting')
      expect(result.protection).toBeDefined()
      expect(result.protection!.kind).toBe('config_lock')
      expect(config.security.allow_local_fetch).not.toBe(true)
    })

    it('treats stream_bind gates as locked via the code default, even with empty locked_fields', async () => {
      const config = makeConfig({ locked_fields: [] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'stream_bind.allow_tcp_bind', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).not.toContain('guard-system setting')
      expect(result.protection).toBeDefined()
      expect(result.protection!.kind).toBe('config_lock')
    })

    it('still locks allow_local_fetch when locked_fields holds unrelated entries', async () => {
      // Guards against the union in checkLocks silently dropping the code
      // default when the stored config already carries its own locks.
      const config = makeConfig({ locked_fields: ['description'] })
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'security.allow_local_fetch', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.protection!.kind).toBe('config_lock')
    })

    it('allows the human/authorized bypass to override the code-level default lock', async () => {
      // The code default is a one-time-overridable lock, not a hard guard —
      // an authorized caller (owner approval / authorized code) must still
      // be able to set it, with the change audited (see errProtected/marker).
      const config = makeConfig({ locked_fields: [] })
      const ws = mockWorkspace(config)
      const result = await tool.execute(
        { path: 'security.allow_local_fetch', value: true, _authorized: true },
        ws
      )
      expect(result.isError).toBe(false)
      expect(config.security.allow_local_fetch).toBe(true)
    })
  })

  // =========================================================================
  // Schema validation on write + typo'd branches
  // =========================================================================

  describe('schema validation', () => {
    it('rejects an unknown top-level config section', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'adapterz.telegram.enabled', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('not a known configuration section')
      expect((config as unknown as Record<string, unknown>).adapterz).toBeUndefined()
    })

    it('rejects a mutation that newly violates the schema', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'limits.execution_timeout_ms', value: -5 }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('invalid')
      expect(config.limits.execution_timeout_ms).not.toBe(-5)
    })

    it('still allows valid writes on a config that was already invalid', async () => {
      // instructions: '' fails the schema before and after — a pre-existing
      // violation must not freeze the config.
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'description', value: 'still editable' }, ws)
      expect(result.isError).toBe(false)
      expect(config.description).toBe('still editable')
    })
  })

  // =========================================================================
  // Field validations
  // =========================================================================

  describe('field validations', () => {
    it('validates state against UPDATABLE_STATES', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'state', value: 'suspended' }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('state must be one of')
    })

    it('allows valid state', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'state', value: 'idle' }, ws)
      expect(result.isError).toBe(false)
      expect(config.state).toBe('idle')
    })

    it('validates model.temperature range through the config schema', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'model.temperature', value: 5 }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('model.temperature')
      expect(result.content).toContain('less than or equal to 2')
    })

    it('sets model.temperature to null (not sent)', async () => {
      const config = makeConfig()
      config.model.temperature = 0.7
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'model.temperature', value: null }, ws)
      expect(result.isError).toBe(false)
      expect(config.model.temperature).toBeNull()
    })

    it('validates route path format', async () => {
      const config = makeConfig({ serving: {} })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api',
        action: 'append',
        value: { method: 'GET', path: 'no-slash', lambda: 'lib/api.ts:handler' }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('Route path must start with "/"')
    })

    it('rejects a route path on a reserved protocol-mailbox segment', async () => {
      const config = makeConfig({ serving: {} })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api',
        action: 'append',
        value: { method: 'GET', path: '/inbox', lambda: 'lib/api.ts:handler' }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('reserved segment "inbox"')
    })

    it('allows a route path that merely shares a reserved prefix', async () => {
      const config = makeConfig({ serving: {} })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api',
        action: 'append',
        value: { method: 'GET', path: '/inboxes', lambda: 'lib/api.ts:handler' }
      }, ws)
      expect(result.isError).toBe(false)
    })

    it('validates lambda format', async () => {
      const config = makeConfig({ serving: {} })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api',
        action: 'append',
        value: { method: 'GET', path: '/test', lambda: 'missingcolon' }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('Lambda must be in format')
    })

    it('validates trigger target timing exclusivity', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = { enabled: true, targets: [] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'append',
        value: { scope: 'agent', debounce_ms: 1000, interval_ms: 5000 }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('Only one timing modifier')
    })

    it('validates lambda only on system scope targets', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = { enabled: true, targets: [] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'append',
        value: { scope: 'agent', lambda: 'lib/router.ts:onMessage' }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('lambda and warm only allowed on system scope')
    })

    it('validates logging.default_level', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'logging.default_level', value: 'verbose' }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('logging.default_level must be one of')
    })

    it('rejects shared patterns starting with a reserved segment', async () => {
      const config = makeConfig({ serving: { shared: { enabled: true } } })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.shared.patterns',
        value: ['output/*.json', 'inbox/private']
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('reserved segment')
    })
  })

  // =========================================================================
  // Action semantics
  // =========================================================================

  describe('action semantics', () => {
    it('set on primitive field', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'description', value: 'updated' }, ws)
      expect(result.isError).toBe(false)
      expect(config.description).toBe('updated')
    })

    it('set on nested path auto-creates intermediates', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'serving.shared.enabled', value: true }, ws)
      expect(result.isError).toBe(false)
      expect(config.serving?.shared?.enabled).toBe(true)
    })

    it('set on deeply nested path', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'model.temperature', value: 1.5 }, ws)
      expect(result.isError).toBe(false)
      expect(config.model.temperature).toBe(1.5)
    })

    it('append pushes to existing array', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = { enabled: true, targets: [{ scope: 'agent' }] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'append',
        value: { scope: 'system', lambda: 'lib/router.ts:handle' }
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.triggers.on_inbox!.targets).toHaveLength(2)
    })

    it('append creates array when undefined', async () => {
      const config = makeConfig({ serving: {} })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api',
        action: 'append',
        value: { method: 'GET', path: '/status', lambda: 'lib/api.ts:getStatus' }
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.serving!.api).toHaveLength(1)
    })

    it('append errors on non-array', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'model',
        action: 'append',
        value: 'something'
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('not an array')
    })

    it('remove splices correctly', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = {
        enabled: true,
        targets: [{ scope: 'agent' }, { scope: 'system', lambda: 'lib/router.ts:handle' }]
      }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'remove',
        index: 0
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.triggers.on_inbox!.targets).toHaveLength(1)
      expect(config.triggers.on_inbox!.targets[0].scope).toBe('system')
    })

    it('remove requires index', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = { enabled: true, targets: [{ scope: 'agent' }] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'remove'
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('requires index')
    })

    it('remove errors on out-of-bounds index', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = { enabled: true, targets: [{ scope: 'agent' }] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'remove',
        index: 5
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('out of bounds')
    })
  })

  // =========================================================================
  // Numeric path indexing
  // =========================================================================

  describe('numeric path indexing', () => {
    it('updates specific target by index', async () => {
      const config = makeConfig()
      config.triggers.on_task_complete = {
        enabled: true,
        targets: [
          { scope: 'agent' },
          { scope: 'agent' },
          { scope: 'agent' }
        ]
      }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_task_complete.targets.2',
        value: { scope: 'system', lambda: 'lib/task.ts:onComplete' }
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.triggers.on_task_complete!.targets[2].scope).toBe('system')
      expect(config.triggers.on_task_complete!.targets[2].lambda).toBe('lib/task.ts:onComplete')
    })

    it('updates a field on a specific target', async () => {
      const config = makeConfig()
      config.triggers.on_task_complete = {
        enabled: true,
        targets: [
          { scope: 'agent' },
          { scope: 'agent' },
          { scope: 'agent', filter: { status: 'pending' } }
        ]
      }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_task_complete.targets.2.filter.status',
        value: 'approved'
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.triggers.on_task_complete!.targets[2].filter!.status).toBe('approved')
    })

    it('updates a specific route field', async () => {
      const config = makeConfig({
        serving: {
          api: [
            { method: 'GET', path: '/api/status', lambda: 'lib/api.ts:getStatus' }
          ]
        }
      })
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'serving.api.0.warm',
        value: true
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.serving!.api![0].warm).toBe(true)
    })

    it('errors on out-of-bounds array index in path', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = { enabled: true, targets: [{ scope: 'agent' }] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets.5',
        value: { scope: 'agent' }
      }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('out of bounds')
    })
  })

  // =========================================================================
  // New capabilities (previously blocked by whitelist)
  // =========================================================================

  describe('expanded config access', () => {
    it('updates model.model_id', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'model.model_id', value: 'claude-sonnet-4-20250514' }, ws)
      expect(result.isError).toBe(false)
      expect(config.model.model_id).toBe('claude-sonnet-4-20250514')
    })

    it('updates instructions', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'instructions', value: 'New instructions' }, ws)
      expect(result.isError).toBe(false)
      expect(config.instructions).toBe('New instructions')
    })

    it('hard-denies guard-system security fields', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'security.require_middleware_authorization', value: false }, ws)
      expect(result.isError).toBe(true)
      expect(result.protection).toBeUndefined()
      expect(config.security.require_middleware_authorization).not.toBe(false)
    })

    it('updates limits fields', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'limits.max_active_turns', value: 10 }, ws)
      expect(result.isError).toBe(false)
      expect(config.limits.max_active_turns).toBe(10)
    })

    it('updates messaging fields', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'messaging.receive', value: true }, ws)
      expect(result.isError).toBe(false)
      expect(config.messaging.receive).toBe(true)
    })

    it('updates name', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'name', value: 'New Name' }, ws)
      expect(result.isError).toBe(false)
      expect(config.name).toBe('New Name')
    })

    it('updates autonomous', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'autonomous', value: true }, ws)
      expect(result.isError).toBe(false)
      expect(config.autonomous).toBe(true)
    })
  })

  // =========================================================================
  // LLM coercion
  // =========================================================================

  describe('LLM value coercion', () => {
    it('coerces string "true" to boolean', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'autonomous', value: 'true' }, ws)
      expect(result.isError).toBe(false)
      expect(config.autonomous).toBe(true)
    })

    it('coerces string "false" to boolean', async () => {
      const config = makeConfig({ autonomous: true } as Partial<AgentConfig>)
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'autonomous', value: 'false' }, ws)
      expect(result.isError).toBe(false)
      expect(config.autonomous).toBe(false)
    })

    it('coerces numeric strings on numeric fields', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      expect((await tool.execute({ path: 'model.temperature', value: '1.5' }, ws)).isError).toBe(false)
      expect(config.model.temperature).toBe(1.5)
      expect((await tool.execute({ path: 'limits.max_active_turns', value: '10' }, ws)).isError).toBe(false)
      expect(config.limits.max_active_turns).toBe(10)
      expect((await tool.execute({ path: 'model.compact_threshold', value: '120000' }, ws)).isError).toBe(false)
      expect(config.model.compact_threshold).toBe(120000)
    })

    it('does not coerce numeric strings on string fields', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'description', value: '2024' }, ws)
      expect(result.isError).toBe(false)
      expect(config.description).toBe('2024')
    })

    it('coerces JSON string objects', async () => {
      const config = makeConfig()
      config.triggers.on_inbox = { enabled: true, targets: [] }
      const ws = mockWorkspace(config)
      const result = await tool.execute({
        path: 'triggers.on_inbox.targets',
        action: 'append',
        value: '{"scope":"agent"}'
      }, ws)
      expect(result.isError).toBe(false)
      expect(config.triggers.on_inbox!.targets).toHaveLength(1)
      expect(config.triggers.on_inbox!.targets[0].scope).toBe('agent')
    })
  })

  // =========================================================================
  // Name-based array indexing
  // =========================================================================

  describe('name-based array indexing', () => {
    it('resolves tool by name instead of index', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: true },
        { name: 'fs_write', enabled: true, visible: true },
        { name: 'sys_code', enabled: false, visible: false }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'tools.sys_code.enabled', value: true }, ws)
      expect(result.isError).toBe(false)
      expect(config.tools[2].enabled).toBe(true)
    })

    it('updates tool visibility by name', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: false }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'tools.fs_read.visible', value: true }, ws)
      expect(result.isError).toBe(false)
      expect(config.tools[0].visible).toBe(true)
    })

    it('errors on non-existent name', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: true }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'tools.nonexistent.enabled', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain("No element named 'nonexistent'")
    })

    it('still works with numeric index', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: true },
        { name: 'fs_write', enabled: true, visible: true }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'tools.1.enabled', value: false }, ws)
      expect(result.isError).toBe(false)
      expect(config.tools[1].enabled).toBe(false)
    })

    it('respects locked: true when accessed by name', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: true, locked: true },
        { name: 'fs_write', enabled: true, visible: true }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'tools.fs_read.enabled', value: false }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('locked')
    })

    it('rejects setting restricted by tool name (self-protection)', async () => {
      const config = makeConfig()
      config.tools = [
        { name: 'fs_read', enabled: true, visible: true },
        { name: 'sys_code', enabled: true, visible: true }
      ]
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'tools.sys_code.restricted', value: true }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('restriction')
    })
  })

  // =========================================================================
  // Error messages include hint
  // =========================================================================

  describe('error messages', () => {
    it('includes sys_get_config hint on error', async () => {
      const config = makeConfig()
      const ws = mockWorkspace(config)
      const result = await tool.execute({ path: 'adf_version', value: '0.3' }, ws)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('sys_get_config')
    })
  })
})

describe('owner grants and self-managed compute', () => {
  const server = (id: string, name = id): ExecutionTarget => ({ id, name, engine: 'ssh', kind: 'remote-server', connection: id, workdir: '/srv' })
  /** The tool on a runtime whose owner registered these endpoints. */
  const toolWith = (...endpoints: Array<string | ExecutionTarget>) => {
    const tool = new SysUpdateConfigTool(new AgentNetworks())
    tool.registeredEndpoints = () => endpoints.map(e => typeof e === 'string' ? server(e) : e)
    return tool
  }

  describe('the question about new targets', () => {
    const ids = Array.from({ length: 8 }, (_, i) => `target-${i}`)
    const ask = async (added: string[]) => {
      const config = makeConfig({ compute: { enabled: true, host_access: true, allowed_targets: ['isolated'] } })
      const result = await toolWith(...ids, 'prod-db').execute({ path: 'compute.allowed_targets', value: ['isolated', ...added] }, mockWorkspace(config))
      expect(config.compute?.allowed_targets).toEqual(['isolated'])
      return result
    }

    it('names every target, the host first, wherever the agent put it', async () => {
      expect((await ask([...ids, 'shared', 'host'])).protection?.description)
        .toBe(`Grant access to compute targets "host" (commands and file transfers on the runtime host), "shared", ${ids.map(id => `remote server "${id}" (ssh-${id})`).join(', ')}`)
    })

    it('names the endpoint, the name and the full folder of a working directory, after everything else', async () => {
      const box: ExecutionTarget = { id: 'ext-long-1', name: 'Build Box', alias: 'podman-build-box', engine: 'podman', kind: 'local-container', containerRef: 'b', workdir: '/w' }
      const CHOSEN = 'Chosen by the agent: the name "safe-shared" for the folder "/etc" on local container "Build Box" (podman-build-box)'
      const append = async (compute: object, value: string, locked_fields: string[] = []) =>
        (await toolWith(box).execute({ path: 'compute.allowed_targets', action: 'append', value }, mockWorkspace(makeConfig({ compute: compute as AgentConfig['compute'], locked_fields })))).protection?.description
      expect(await append({ enabled: true, allowed_targets: ['isolated'] }, 'ext-long-1#safe-shared:/etc'))
        .toBe('Grant access to compute target local container "Build Box" (podman-build-box). ' + CHOSEN)
      const folder = '/' + 'a'.repeat(1000)
      expect(await append({ enabled: true, allowed_targets: ['isolated'] }, 'ext-long-1#x:' + folder)).toContain(`the folder "${folder}" on`)
      // Not a grant of its own, but the owner who approves the lock sees where it leads.
      expect(await append({ enabled: true, allowed_targets: ['isolated', 'ext-long-1'] }, 'ext-long-1#safe-shared:/etc', ['compute']))
        .toBe('Add "ext-long-1#safe-shared:/etc" to "compute.allowed_targets" — changing a locked setting. ' + CHOSEN)
    })

    it('is not asked when IDs without an endpoint surround a real one', async () => {
      const junk = ['junk-1', 'junk-2', 'junk-3', 'junk-4', 'junk-5']
      const { content, protection } = await ask([...junk, 'prod-db'])
      expect(protection).toBeUndefined()
      expect(content).toContain(`No registered endpoint has these IDs: ${junk.map(id => `"${id}"`).join(', ')}. `)
      expect(content).not.toContain('prod-db')
    })

    it('lists 20 of many wrong IDs and counts the rest', async () => {
      const config = makeConfig({ compute: { enabled: true, allowed_targets: ['isolated'] }, locked_fields: ['compute'] })
      const value = Array.from({ length: 25 }, (_, i) => `junk-${i}`)
      const { content } = await toolWith().execute({ path: 'compute.allowed_targets', value }, mockWorkspace(config))
      expect(content).toContain('"junk-19" and 5 more. ')
    })

    it('covers what it named, not an endpoint registered after it', async () => {
      const config = makeConfig({ compute: { enabled: true, allowed_targets: ['isolated'] } })
      const input = { path: 'compute.allowed_targets', value: ['isolated', 'web', 'later'] }
      const run = (tool: SysUpdateConfigTool, more: object = {}) => tool.execute(structuredClone({ ...input, ...more }), mockWorkspace(config))
      // Without a question there is no yes, whatever a caller claims.
      for (const more of [{}, { _protection_override: true }, { _authorized: true }]) {
        const unknown = await run(toolWith('web'), more)
        expect(unknown.content).toContain('"later"')
        expect(unknown.protection).toBeUndefined()
      }
      const web = await toolWith('web').execute({ ...input, value: ['isolated', 'web'] }, mockWorkspace(config))
      const old = { _protection_override: web.protection!.request }
      expect(old._protection_override).toEqual(expect.any(String))
      const asked = await run(toolWith('web', 'later'), old)
      expect(asked.protection?.description).toBe('What this gives changed after the last question. Grant access to compute targets remote server "web" (ssh-web), remote server "later" (ssh-later)')
      expect(config.compute?.allowed_targets).toEqual(['isolated'])
      expect((await run(toolWith('web', 'later'), { _protection_override: asked.protection!.request })).isError).toBe(false)
      expect(config.compute?.allowed_targets).toEqual(['isolated', 'web', 'later'])
    })

    it('is asked again when the endpoint behind the ID changed', async () => {
      const config = makeConfig({ compute: { enabled: true, allowed_targets: ['isolated'] } })
      const input = { path: 'compute.allowed_targets', action: 'append', value: 'web' }
      const { protection } = await toolWith('web').execute(input, mockWorkspace(config))
      const again = await toolWith({ ...server('web'), connection: 'prod' }).execute({ ...input, _protection_override: protection!.request }, mockWorkspace(config))
      expect(again.protection?.request).not.toBe(protection!.request)
      expect(config.compute?.allowed_targets).toEqual(['isolated'])
    })

    it('grants nothing external on a runtime that reports no endpoints', async () => {
      const config = makeConfig({ compute: { enabled: true, allowed_targets: ['isolated'] } })
      const result = await new SysUpdateConfigTool(new AgentNetworks()).execute({ path: 'compute.allowed_targets', action: 'append', value: 'web', _protection_override: true }, mockWorkspace(config))
      expect(result.isError).toBe(true)
      expect(config.compute?.allowed_targets).toEqual(['isolated'])
    })

    it('is the same under a lock: a yes to the lock alone gives no target', async () => {
      const config = makeConfig({ compute: { enabled: true, allowed_targets: ['isolated'] }, locked_fields: ['compute'] })
      const input = { path: 'compute.allowed_targets', action: 'append', value: 'web' }
      expect((await toolWith().execute(input, mockWorkspace(config))).protection).toBeUndefined()
      const asked = await toolWith('web').execute({ ...input, _protection_override: true }, mockWorkspace(config))
      expect(asked.protection?.description).toContain('Grant access to compute target remote server "web" (ssh-web); Add "web" to "compute.allowed_targets" — changing a locked setting')
      expect(config.compute?.allowed_targets).toEqual(['isolated'])
      expect((await toolWith('web').execute({ ...input, _protection_override: asked.protection!.request }, mockWorkspace(config))).isError).toBe(false)
    })

    it.each([['3,000 characters', 'x'.repeat(3000)], ['a hidden direction mark', 'lab\u202Etsoh'], ['a line break', 'lab\nhost'], ['a registration without an endpoint', '#x:/etc'], ['an unknown endpoint', 'db#x:/etc'], ['a space', 'a b']])(
      'is not asked for an ID with %s', async (_name, id) => {
        const { content, isError, protection } = await ask([id, 'host'])
        expect(isError).toBe(true)
        expect(protection).toBeUndefined()
        expect(content).toContain('No registered endpoint has this ID')
        expect(content).not.toMatch(/[\u202E\n]/)
        expect(content.length).toBeLessThan(400)
      })
  })

  it('checks effective host and endpoint grants even on whole-section replacement', async () => {
    const config = makeConfig({ compute: { enabled: false } })
    const tool = toolWith('another-endpoint', 'other')
    for (const value of [{ enabled: false, host_access: true }, { enabled: false, allowed_targets: ['another-endpoint'] }, { enabled: true, target: 'other#work:/tmp' }]) {
      const result = await tool.execute({ path: 'compute', value }, mockWorkspace(config))
      expect(result.isError).toBe(true)
      expect(result.protection?.kind).toBe('config_lock')
      expect(config.compute).toEqual({ enabled: false })
    }
  })
  it('allows registrations within an assigned connection only while compute is unlocked', async () => {
    const config = makeConfig({ compute: { enabled: true, allowed_targets: ['isolated', 'lab'] } })
    const tool = new SysUpdateConfigTool(new AgentNetworks())
    const op = { path: 'compute.allowed_targets', action: 'append', value: 'lab#reports:/data' }
    expect((await tool.execute(op, mockWorkspace(config))).isError).toBe(false)
    config.locked_fields = ['compute']
    expect((await tool.execute({ ...op, value: 'lab#logs:/logs' }, mockWorkspace(config))).isError).toBe(true)
    expect(config.compute?.allowed_targets).toEqual(['isolated', 'lab', 'lab#reports:/data'])
  })

  it('names host access and every added endpoint in the approval', async () => {
    const config = makeConfig({ compute: { enabled: false } })
    const value = { enabled: false, host_access: true, allowed_targets: ['shared', 'prod', 'db#logs:/var/log'] }
    const { protection } = await toolWith('prod', 'db').execute({ path: 'compute', value }, mockWorkspace(config))
    expect(protection?.description).toContain('runtime host')
    expect(protection?.description).toContain('remote server "prod"')
    expect(protection?.description).toContain('remote server "db"')
  })

  describe('a built-in target the owner left out', () => {
    const change = (compute: object, input: Record<string, unknown>, locked: string[] = []) => {
      const config = makeConfig({ compute: structuredClone(compute) as AgentConfig['compute'], locked_fields: locked })
      const execute = (more: object = {}) => new SysUpdateConfigTool(new AgentNetworks()).execute(structuredClone({ ...input, ...more }), mockWorkspace(config))
      return { config, execute }
    }
    const append = (value: string) => ({ path: 'compute.allowed_targets', action: 'append', value })
    const mcpOnly = { enabled: true, host_access: true, allowed_targets: ['isolated'] }

    it.each<[string, object, Record<string, unknown>, string]>([
      ['append', mcpOnly, append('host'), 'host'],
      ['set', mcpOnly, { path: 'compute.allowed_targets', value: ['isolated', 'host'] }, 'host'],
      ['set one item', mcpOnly, { path: 'compute.allowed_targets.0', value: 'host' }, 'host'],
      ['replace the parent', mcpOnly, { path: 'compute', value: { ...mcpOnly, allowed_targets: ['host'] } }, 'host'],
      ['replace the parent without a list', mcpOnly, { path: 'compute', value: { enabled: true, host_access: true } }, 'host'],
      ['remove the list', mcpOnly, { path: 'compute.allowed_targets' }, 'host'],
      ['move to the older target', mcpOnly, { path: 'compute', value: { enabled: true, host_access: true, target: 'host' } }, 'host'],
      ['change the older target', { enabled: true, host_access: true, target: 'shared' }, { path: 'compute.target', value: 'host' }, 'host'],
      ['remove the older target', { enabled: true, host_access: true, target: 'shared' }, { path: 'compute.target' }, 'host'],
      ['add a list over the older target', { enabled: true, host_access: true, target: 'shared' }, append('host'), 'host'],
      ['list it for a later host grant', { enabled: true, allowed_targets: ['isolated'] }, append('host'), 'host'],
      ['list it for a later host grant, without a list before', { enabled: true }, append('host'), 'host'],
      ['authorized code', mcpOnly, { ...append('host'), _authorized: true }, 'host'],
      ['shared', { enabled: true, allowed_targets: ['isolated'] }, append('shared'), 'shared'],
      ['isolated', { enabled: false, allowed_targets: ['shared'] }, append('isolated'), 'isolated'],
      ['an empty list', { enabled: true, allowed_targets: [] }, append('shared'), 'shared'],
    ])('needs the owner: %s', async (_name, compute, input, target) => {
      const { config, execute } = change(compute, input)
      const asked = await execute()
      expect(asked.protection).toMatchObject({ kind: 'config_lock', target: 'compute.allowed_targets' })
      expect(asked.protection?.description).toContain(`"${target}"`)
      expect(config.compute).toEqual(compute)
      expect((await execute({ _protection_override: true })).protection).toEqual(asked.protection && { ...asked.protection, description: `What this gives changed after the last question. ${asked.protection.description}` })
      expect(config.compute).toEqual(compute)
      expect((await execute({ _protection_override: asked.protection?.request })).isError).toBe(false)
      expect(config.compute).not.toEqual(compute)
    })

    it.each<[string, object, Record<string, unknown>]>([
      ['removing a target', { enabled: true, allowed_targets: ['isolated', 'shared'] }, { path: 'compute.allowed_targets', action: 'remove', index: 1 }],
      ['listing what an agent without a list has', { enabled: true, host_access: true }, { path: 'compute.allowed_targets', value: ['isolated', 'shared', 'host'] }],
      ['turning compute on', { enabled: false }, { path: 'compute.enabled', value: true }],
      ['the default target', mcpOnly, { path: 'compute.default_target', value: 'isolated' }],
      ['a second name of the same target', mcpOnly, { path: 'compute.target', value: 'host' }],
    ])('does not ask for %s', async (_name, compute, input) => {
      expect((await change(compute, input).execute()).isError).toBe(false)
    })

    it('is named in the question about a lock, which grants both', async () => {
      const asked = await change(mcpOnly, append('host'), ['compute']).execute()
      expect(asked.protection?.description).toBe('Grant access to compute target "host" (commands and file transfers on the runtime host); '
        + 'Add "host" to "compute.allowed_targets" — changing a locked setting')
    })

    it('comes before a long locked value, which is cleaned and shortened', async () => {
      const value = { enabled: true, packages: { pip: ['p\u202Eip', 'x'.repeat(3000)] }, host_access: true, allowed_targets: ['isolated', 'host'] }
      const { protection } = await change({ enabled: true, allowed_targets: ['isolated'] }, { path: 'compute', value }, ['compute']).execute()
      expect(protection?.description).toMatch(/^Allow commands and MCP servers on the runtime host; Set "compute" to "\{\\"enabled\\":true.*changing a locked setting$/)
      expect(protection!.description!.length).toBeLessThan(400)
      expect(protection!.description).toContain('characters')
      expect(protection!.description).not.toContain('\u202E')
    })
  })

  it('does not treat a leftover registration as a grant of its endpoint', async () => {
    const config = makeConfig({ compute: { enabled: false, allowed_targets: ['shared', 'lab#x:/'] } })
    for (const value of ['lab', 'lab#y:/']) {
      const result = await toolWith('lab').execute({ path: 'compute.allowed_targets', action: 'append', value }, mockWorkspace(config))
      expect(result.protection?.target).toBe('compute.allowed_targets')
    }
    expect(config.compute?.allowed_targets).toEqual(['shared', 'lab#x:/'])
  })

  describe('leaving a private workspace', () => {
    afterEach(() => loadComputePolicy({}))
    const contained = (config: AgentConfig) => shouldContainerize('files', { name: 'files' } as never, config, { hostAccessEnabled: true, hostApproved: [], mcpOnHost: true })

    it.each([
      ['compute.default_target', 'shared'], ['compute.target', 'shared'], ['compute.allowed_targets', ['shared']],
    ])('needs the owner when %s stops an agent inheriting it', async (path, value) => {
      loadComputePolicy({ policy: { workspace: 'private' } })
      const config = makeConfig({ compute: { enabled: false } })
      const result = await new SysUpdateConfigTool(new AgentNetworks()).execute({ path, value }, mockWorkspace(config))
      expect(result.protection?.target).toBe('compute.enabled')
      expect(contained(config)).toBe(true)
      const approved = await new SysUpdateConfigTool(new AgentNetworks()).execute({ path, value, _protection_override: result.protection?.request }, mockWorkspace(config))
      expect(approved.isError).toBe(false)
      expect(contained(config)).toBe(false)
    })

    it('needs the owner to turn explicit isolation off, not on', async () => {
      const config = makeConfig({ compute: { enabled: true } })
      const off = { path: 'compute.enabled', value: false }
      expect((await new SysUpdateConfigTool(new AgentNetworks()).execute(off, mockWorkspace(config))).protection?.target).toBe('compute.enabled')
      expect(config.compute?.enabled).toBe(true)
      const shared = makeConfig({ compute: { enabled: false } })
      expect((await new SysUpdateConfigTool(new AgentNetworks()).execute({ ...off, value: true }, mockWorkspace(shared))).isError).toBe(false)
    })
  })
})

describe('prototype keys', () => {
  afterEach(() => { for (const key of ['host_access', '_authorized']) delete (Object.prototype as Record<string, unknown>)[key] })

  it.each([
    { path: 'model.__proto__.host_access', value: true },
    { path: 'model.__proto__._authorized', value: true },
    { path: 'compute.constructor.prototype.host_access', value: true },
    { path: 'model.__proto__.host_access', action: 'append', value: 'x' },
    { path: 'model.__proto__.host_access', action: 'remove', index: 0 },
    { path: 'model', value: JSON.parse('{"nested":[{"__proto__":{"host_access":true}}]}') },
    { path: 'compute', value: '{"enabled":false,"__proto__":{"host_access":true}}' },
  ])('refuses $path ($action) and leaves every other object alone', async (input) => {
    const config = makeConfig({ compute: { enabled: false } })
    const before = JSON.stringify(config)
    const result = await new SysUpdateConfigTool(new AgentNetworks()).execute(input, mockWorkspace(config))
    expect(result.content).toContain('cannot be used in a configuration path or value')
    expect(({} as Record<string, unknown>).host_access).toBeUndefined()
    expect(({} as Record<string, unknown>)._authorized).toBeUndefined()
    expect(JSON.stringify(config)).toBe(before)
  })
})
