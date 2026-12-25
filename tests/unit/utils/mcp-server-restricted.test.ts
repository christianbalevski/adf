import { expect, it } from 'vitest'
import { restrictingMcpServer, toolIsRestricted } from '../../../src/shared/utils/tool-declarations'

it('names a restricted server that covers a tool, also when a longer name of another server fits', () => {
  const longer = { mcp: { servers: [{ name: 'git' }, { name: 'git_hub', restricted: true }] } }
  expect(restrictingMcpServer('mcp_git_hub_push', longer)).toBe('git_hub')
  expect(restrictingMcpServer('mcp_git_push', longer)).toBeUndefined()
  expect(restrictingMcpServer('fs_read', longer)).toBeUndefined()
  expect(restrictingMcpServer('mcp_git_hub_push', {})).toBeUndefined()

  const shorter = { mcp: { servers: [{ name: 'git', restricted: true }, { name: 'git_hub' }] } }
  expect(restrictingMcpServer('mcp_git_hub_push', shorter)).toBe('git')
  expect(toolIsRestricted('mcp_git_hub_push', shorter)).toBe(true)
})

it('a tool is restricted by any declaration of it, or by its server whatever the tool declares', () => {
  const config = {
    tools: [{ name: 'mcp_git_hub_push', restricted: false }, { name: 'fs_read' }, { name: 'fs_read', restricted: true }, { name: 'mcp_git_push' }],
    mcp: { servers: [{ name: 'git' }, { name: 'git_hub', restricted: true }] },
  }
  expect(['mcp_git_hub_push', 'mcp_git_hub_new', 'fs_read', 'mcp_git_push', 'fs_write'].filter((name) => toolIsRestricted(name, config)))
    .toEqual(['mcp_git_hub_push', 'mcp_git_hub_new', 'fs_read'])
})
