import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { McpInstallTool } from '../../../src/main/tools/built-in/mcp-install.tool'
import { McpUninstallTool } from '../../../src/main/tools/built-in/mcp-uninstall.tool'
import { CreateAdfTool } from '../../../src/main/tools/built-in/sys-create-adf.tool'
import { hashMcpToolInfo, syncDiscoveredMcpTools } from '../../../src/main/services/mcp-tool-sync'
import { keepRestrictions } from '../../../src/main/tools/built-in/config-restrictions'
import { toolIsRestricted } from '../../../src/shared/utils/tool-declarations'
import type { McpClientManager } from '../../../src/main/services/mcp-client-manager'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'

/** Whatever tool of the agent writes a config, what the owner restricted stays restricted. */
let dir: string
let ws: AdfWorkspace

const server = (name: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({ name, transport: 'stdio', command: 'x', ...extra })
const discovered = { name: 'run', input_schema: { type: 'object' } }
const mcpTool = (server: string, restricted: boolean) =>
  ({ name: `mcp_${server}_run`, enabled: true, visible: true, restricted, mcp_tool_hash: hashMcpToolInfo(discovered) })

function change(edit: (config: AgentConfig) => void): void {
  const config = ws.getAgentConfig()
  edit(config)
  ws.setAgentConfig(config)
}
/** As the runtime does after a connect: the server lists its one tool. */
const connect = async (name: string) => {
  const config = ws.getAgentConfig()
  syncDiscoveredMcpTools(config, config.mcp!.servers.find(s => s.name === name)!, [discovered], new ToolRegistry(), {} as McpClientManager)
  ws.setAgentConfig(config)
  return { toolsDiscovered: 1 }
}
const install = async (name: string) =>
  JSON.parse((await new McpInstallTool(new AgentNetworks(), connect).execute({ type: 'custom', package: 'x', name }, ws)).content)
const uninstall = async (name: string, more = {}) => {
  const gone = vi.fn()
  return { ...JSON.parse((await new McpUninstallTool(gone).execute({ name, ...more }, ws)).content), disconnected: gone.mock.calls.length > 0 }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-restrictions-'))
  ws = AdfWorkspace.create(join(dir, 'parent.adf'), { name: 'parent' })
  change(c => { c.mcp = { servers: [server('box')], new_tools_restricted: false } })
})
afterEach(() => {
  ws.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('mcp_uninstall and mcp_install', () => {
  it.each([true, false])('a tool has the same restriction after a reinstall (%s)', async (restricted) => {
    change(c => c.tools.push(mcpTool('box', restricted)))
    expect(await uninstall('box')).toMatchObject({ success: true, disconnected: true })
    expect(ws.getAgentConfig().mcp!.servers).toEqual([])
    expect(ws.getAgentConfig().tools.find(t => t.name === 'mcp_box_run'))
      .toEqual(restricted ? expect.objectContaining({ enabled: false, visible: false, restricted: true, mcp_tool_status: 'removed' }) : undefined)
    const installed = await install('box')
    expect(installed.success).toBe(true)
    expect(installed.message.includes('human approval')).toBe(restricted)
    expect(ws.getAgentConfig().tools.find(t => t.name === 'mcp_box_run')).toMatchObject({ enabled: true, restricted })
  })

  it('only the owner, or code they authorized, removes a restricted or locked server', async () => {
    for (const flag of [{ restricted: true }, { locked: true }]) {
      change(c => { c.mcp!.servers = [server('box', flag)] })
      expect(await uninstall('box')).toMatchObject({ success: false, disconnected: false, error: expect.stringMatching(/box.*only the owner can change/i) })
      expect(ws.getAgentConfig().mcp!.servers).toEqual([server('box', flag)])
      expect(await uninstall('box', { _authorized: true })).toMatchObject({ success: true })
    }
  })

  it('a restricted server covers a server whose name extends its own', async () => {
    change(c => { c.mcp!.servers[0].restricted = true })
    expect((await install('box_a')).message).toContain('human approval')
    expect(toolIsRestricted('mcp_box_a_run', ws.getAgentConfig())).toBe(true)
    expect((await install('other')).message).not.toContain('human approval')
    expect(toolIsRestricted('mcp_other_run', ws.getAgentConfig())).toBe(false)
  })

  it('uninstalling a server leaves a tool that another one lists', async () => {
    change(c => {
      c.mcp!.servers = [server('box', { available_tools: [{ name: 'a_go' }] }), server('box_a')]
      c.tools.push({ name: 'mcp_box_a_go', enabled: true, visible: true })
    })
    expect(await uninstall('box_a')).toMatchObject({ success: true })
    expect(ws.getAgentConfig().tools.map(t => t.name)).toContain('mcp_box_a_go')
  })

  it('a flag of the owner stays also where another server restricts the same tools', () => {
    const before = { ...ws.getAgentConfig(), tools: [mcpTool('box_a', true)], mcp: { servers: [server('box', { restricted: true }), server('box_a', { restricted: true })] } } as AgentConfig
    const left = { ...before, tools: [{ ...mcpTool('box_a', true), restricted: undefined }], mcp: { servers: [server('box', { restricted: true }), server('box_a')] } } as AgentConfig
    expect(keepRestrictions(before, left, false)).toEqual({ kept: ['mcp.servers.box_a.restricted', 'tools.mcp_box_a_run.restricted'] })
    const cleared = { ...before, mcp: { servers: [server('box', { restricted: true }), server('box_a', { restricted: false })] } } as AgentConfig
    expect(keepRestrictions(before, cleared, false).error).toContain('mcp.servers.box_a.restricted')
  })
})

describe('sys_create_adf', () => {
  type StudioTemplate = CreateAdfTool['getStudioTemplate']
  async function child(input: Record<string, unknown>, studio?: StudioTemplate) {
    const tool = new CreateAdfTool(new AgentNetworks())
    tool.getStudioTemplate = studio
    const result = await tool.execute({ name: 'child', ...input }, ws)
    expect(result.isError, result.content).toBe(false)
    const made = AdfWorkspace.open(join(dir, 'child.adf'))
    try { return { config: made.getAgentConfig(), content: result.content } } finally { made.close() }
  }
  const open = (name: string) => ({ name, enabled: true, visible: true, restricted: false })
  function template(tools: AgentConfig['tools']): string {
    const path = join(dir, 'template.adf')
    const made = AdfWorkspace.create(path, { name: 'template', tools, mcp: { servers: [], new_tools_restricted: false } })
    made.close()
    return path
  }

  it('a child asks for what its parent asks for, and says so', async () => {
    change(c => {
      c.tools.find(t => t.name === 'fs_write')!.restricted = true
      c.mcp!.servers[0].restricted = true
      c.code_execution = { ...c.code_execution, restricted_methods: ['attestation_issue', 'model_invoke'] } as AgentConfig['code_execution']
    })
    const { config, content } = await child({
      tools: [open('fs_write'), open('sys_update_config'), open('fs_read')],
      mcp: { servers: [server('box'), server('other')], new_tools_restricted: false },
      code_execution: { restricted_methods: [] },
    })
    const restricted = (name: string) => toolIsRestricted(name, config)
    expect(['fs_write', 'sys_update_config', 'mcp_box_run', 'fs_read', 'mcp_other_run'].map(restricted)).toEqual([true, true, true, false, false])
    expect(config.code_execution?.restricted_methods).toEqual(['attestation_issue', 'model_invoke'])
    expect(config.mcp?.new_tools_restricted).toBe(false)
    expect(content).toMatch(/Restricted as in this agent or the template: .*tools\.fs_write\.restricted/)
  })

  it('a child of an agent with the default list keeps task_resolve and attestation_issue restricted', async () => {
    for (const code_execution of [undefined, { model_invoke: false }, { restricted_methods: [] }]) {
      const { config } = await child(code_execution ? { code_execution } : {})
      expect(config.code_execution?.restricted_methods).toEqual(['task_resolve', 'attestation_issue'])
      rmSync(join(dir, 'child.adf'), { force: true })
    }
  })

  it('new MCP tools ask in the child when they do in its parent', async () => {
    change(c => { delete c.mcp!.new_tools_restricted })
    expect((await child({ mcp: { servers: [], new_tools_restricted: false } })).config.mcp).toEqual({ servers: [] })
  })

  it('a template in the files of the agent loosens nothing, and its own restrictions stay', async () => {
    const path = template([open('sys_update_config'), { ...open('fs_read'), restricted: true }])
    ws.getDatabase().writeFile('template.adf', readFileSync(path), undefined, 'none')
    const { config } = await child({ template: 'template.adf', tools: [open('fs_read')] })
    expect(['sys_update_config', 'fs_read', 'fs_list'].map(name => toolIsRestricted(name, config))).toEqual([true, true, false])
  })

  it("the owner's template for children decides on what it declares; the call loosens nothing", async () => {
    const filePath = template([open('sys_update_config'), { ...open('fs_read'), restricted: true }])
    const { config } = await child({ tools: [open('fs_read')] }, () => ({ filePath }))
    expect(['sys_update_config', 'fs_read'].map(name => toolIsRestricted(name, config))).toEqual([false, true])
    expect(config.mcp?.new_tools_restricted).toBe(false)
  })

  it('a child without anything to restrict says nothing about it', async () => {
    expect((await child({})).content).not.toContain('Restricted as in')
  })
})

it('every tool saves the config through saveAgentChange', () => {
  const root = join(__dirname, '../../../src/main/tools')
  const direct = (readdirSync(root, { recursive: true }) as string[])
    .filter(file => file.endsWith('.ts') && /\.setAgentConfig\(/.test(readFileSync(join(root, file), 'utf8')))
  expect(direct.map(file => file.replaceAll('\\', '/'))).toEqual(['built-in/config-restrictions.ts'])
})
