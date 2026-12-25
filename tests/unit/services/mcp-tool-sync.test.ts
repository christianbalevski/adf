import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { hashMcpToolInfo, syncDiscoveredMcpTools } from '../../../src/main/services/mcp-tool-sync'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { McpClientManager } from '../../../src/main/services/mcp-client-manager'

function configWithTools(tools: AgentConfig['tools']): AgentConfig {
  return {
    id: 'agent',
    name: 'Agent',
    handle: 'agent',
    state: 'idle',
    start_in: 'idle',
    model: { provider: 'test', model_id: 'test' },
    tools,
    security: {},
    code: {
      model_invoke: false,
      sys_lambda: false,
      task_resolve: false,
      loop_inject: false,
      get_identity: false,
      set_identity: true,
      emit_event: true
    },
    mcp: { servers: [] },
    metadata: { created_at: 'now', updated_at: 'now' }
  } as AgentConfig
}

describe('syncDiscoveredMcpTools', () => {
  it('leaves the tools of a server whose name starts the same', () => {
    const other = { name: 'mcp_git_hub_search', enabled: true, visible: true, restricted: false }
    const own = { name: 'mcp_git_gone', enabled: true, visible: true, restricted: false }
    const config = configWithTools([{ ...other }, { ...own }])
    const git: McpServerConfig = { name: 'git', transport: 'stdio' }
    config.mcp = { servers: [git, { name: 'git_hub', transport: 'stdio' }] }
    syncDiscoveredMcpTools(config, git, [], new ToolRegistry(), {} as McpClientManager)
    expect(config.tools[0]).toEqual(other)
    expect(config.tools[1]).toMatchObject({ name: 'mcp_git_gone', enabled: false, mcp_tool_status: 'removed' })
  })

  it('adds new MCP tools enabled, visible, and HIL-gated', () => {
    const config = configWithTools([])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }
    const changed = syncDiscoveredMcpTools(
      config,
      server,
      [{ name: 'search', input_schema: { type: 'object' } }],
      new ToolRegistry(),
      {} as McpClientManager
    )

    expect(changed).toBe(true)
    expect(config.tools[0]).toMatchObject({
      name: 'mcp_docs_search',
      enabled: true,
      visible: true,
      restricted: true,
      mcp_tool_status: 'new'
    })
  })

  it('disables and HIL-gates changed MCP tool declarations', () => {
    const config = configWithTools([{
      name: 'mcp_docs_search',
      enabled: true,
      visible: true,
      restricted: false,
      mcp_tool_hash: 'old'
    }])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }

    syncDiscoveredMcpTools(
      config,
      server,
      [{ name: 'search', description: 'new', input_schema: { type: 'object' } }],
      new ToolRegistry(),
      {} as McpClientManager
    )

    expect(config.tools[0]).toMatchObject({
      enabled: false,
      visible: false,
      restricted: true,
      mcp_tool_status: 'changed'
    })
  })

  it('preserves user choices when an MCP tool reconnects unchanged', () => {
    const tool = { name: 'search', input_schema: { type: 'object' } }
    const config = configWithTools([{
      name: 'mcp_docs_search',
      enabled: false,
      visible: true,
      restricted: false,
      mcp_tool_hash: hashMcpToolInfo(tool)
    }])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }

    const changed = syncDiscoveredMcpTools(config, server, [tool], new ToolRegistry(), {} as McpClientManager)

    expect(changed).toBe(true) // available_tools cache was populated
    expect(config.tools[0]).toMatchObject({
      enabled: false,
      visible: true,
      restricted: false,
    })
  })

  it('ignores object key order in cached schemas but detects changed argument order', () => {
    const config = configWithTools([])
    const registry = new ToolRegistry()
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }
    const discover = (input_schema: Record<string, unknown>) => syncDiscoveredMcpTools(
      config, server, [{ name: 'search', input_schema }], registry, {} as McpClientManager,
    )
    expect(discover({ type: 'object', required: ['a', 'b'] })).toBe(true)
    expect(discover({ required: ['a', 'b'], type: 'object' })).toBe(false)
    expect(discover({ required: ['b', 'a'], type: 'object' })).toBe(true)
    expect(config.tools[0]).toMatchObject({ enabled: false, restricted: true, mcp_tool_status: 'changed' })
  })

  it('marks missing MCP tools as removed', () => {
    const config = configWithTools([{
      name: 'mcp_docs_search',
      enabled: true,
      visible: true,
      mcp_tool_hash: 'hash'
    }])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }

    syncDiscoveredMcpTools(config, server, [], new ToolRegistry(), {} as McpClientManager)

    expect(config.tools[0]).toMatchObject({
      enabled: false,
      visible: false,
      mcp_tool_status: 'removed'
    })
  })

  it('restores a reappearing tool as enabled, visible, and HIL-gated', () => {
    const tool = { name: 'search', input_schema: { type: 'object' } }
    const config = configWithTools([{
      name: 'mcp_docs_search',
      enabled: false,
      visible: false,
      restricted: false,
      mcp_tool_hash: hashMcpToolInfo(tool),
      mcp_tool_status: 'removed'
    }])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }

    syncDiscoveredMcpTools(
      config,
      server,
      [tool],
      new ToolRegistry(),
      {} as McpClientManager
    )

    expect(config.tools[0]).toMatchObject({
      enabled: true,
      visible: true,
      restricted: true,
      mcp_tool_status: 'new'
    })
  })
})

describe('syncDiscoveredMcpTools with mcp.new_tools_restricted: false', () => {
  function unrestrictedConfig(tools: AgentConfig['tools']): AgentConfig {
    const config = configWithTools(tools)
    config.mcp = { servers: [], new_tools_restricted: false }
    return config
  }

  it('adds new MCP tools without the HIL gate', () => {
    const config = unrestrictedConfig([])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }
    syncDiscoveredMcpTools(config, server, [{ name: 'search', input_schema: { type: 'object' } }], new ToolRegistry(), {} as McpClientManager)
    expect(config.tools[0]).toMatchObject({ name: 'mcp_docs_search', enabled: true, visible: true, restricted: false, mcp_tool_status: 'new' })
  })

  // The setting is for tools the owner has not decided on; this one has a flag.
  it.each([true, false])('a tool that is listed again keeps its flag (%s)', (restricted) => {
    const tool = { name: 'search', input_schema: { type: 'object' } }
    const config = unrestrictedConfig([{ name: 'mcp_docs_search', enabled: false, visible: false, restricted, mcp_tool_hash: hashMcpToolInfo(tool), mcp_tool_status: 'removed' }])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }
    syncDiscoveredMcpTools(config, server, [tool], new ToolRegistry(), {} as McpClientManager)
    expect(config.tools[0]).toMatchObject({ enabled: true, visible: true, restricted, mcp_tool_status: 'new' })
  })

  it('still disables and HIL-gates a tool whose schema changed', () => {
    const config = unrestrictedConfig([{ name: 'mcp_docs_search', enabled: true, visible: true, restricted: false, mcp_tool_hash: 'old' }])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }
    syncDiscoveredMcpTools(config, server, [{ name: 'search', description: 'new', input_schema: { type: 'object' } }], new ToolRegistry(), {} as McpClientManager)
    expect(config.tools[0]).toMatchObject({ enabled: false, visible: false, restricted: true, mcp_tool_status: 'changed' })
  })

  it('leaves already declared tools alone when the flag flips', () => {
    const tool = { name: 'search', input_schema: { type: 'object' } }
    const config = unrestrictedConfig([{ name: 'mcp_docs_search', enabled: true, visible: true, restricted: true, mcp_tool_hash: hashMcpToolInfo(tool) }])
    const server: McpServerConfig = { name: 'docs', transport: 'stdio' }
    syncDiscoveredMcpTools(config, server, [tool], new ToolRegistry(), {} as McpClientManager)
    expect(config.tools[0]).toMatchObject({ restricted: true })
  })
})
