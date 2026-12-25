import { expect, it } from 'vitest'
import { mcpServerIsRestricted, toolIsRestricted } from '../../../src/shared/utils/tool-declarations'

it('attributes a tool to the longest matching server name', () => {
  const config = { mcp: { servers: [{ name: 'git' }, { name: 'git_hub', restricted: true }] } }
  expect(mcpServerIsRestricted('mcp_git_hub_push', config)).toBe(true)
  expect(mcpServerIsRestricted('mcp_git_push', config)).toBe(false)
  expect(mcpServerIsRestricted('fs_read', config)).toBe(false)
  expect(mcpServerIsRestricted('mcp_git_hub_push', {})).toBe(false)
})

it('a tool is restricted by any declaration of it, or by its server whatever the tool declares', () => {
  const config = {
    tools: [{ name: 'mcp_git_hub_push', restricted: false }, { name: 'fs_read' }, { name: 'fs_read', restricted: true }, { name: 'mcp_git_push' }],
    mcp: { servers: [{ name: 'git' }, { name: 'git_hub', restricted: true }] },
  }
  expect(['mcp_git_hub_push', 'mcp_git_hub_new', 'fs_read', 'mcp_git_push', 'fs_write'].filter((name) => toolIsRestricted(name, config)))
    .toEqual(['mcp_git_hub_push', 'mcp_git_hub_new', 'fs_read'])
})
