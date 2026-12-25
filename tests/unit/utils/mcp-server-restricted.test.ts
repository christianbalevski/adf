import { expect, it } from 'vitest'
import { mcpServerIsRestricted } from '../../../src/shared/utils/tool-declarations'

it('attributes a tool to the longest matching server name', () => {
  const config = { mcp: { servers: [{ name: 'git' }, { name: 'git_hub', restricted: true }] } }
  expect(mcpServerIsRestricted('mcp_git_hub_push', config)).toBe(true)
  expect(mcpServerIsRestricted('mcp_git_push', config)).toBe(false)
  expect(mcpServerIsRestricted('fs_read', config)).toBe(false)
  expect(mcpServerIsRestricted('mcp_git_hub_push', {})).toBe(false)
})
