import { expect, it } from 'vitest'
import { registrationFromAgentServer } from '../../../src/renderer/components/mcp/runtime-mcp-servers'
import type { McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import { pinServerConfigToRegistration } from '../../../src/shared/utils/mcp-config'

const server: McpServerConfig = { name: 'notes', transport: 'http', url: 'https://example.test/mcp', source: 'http:https://example.test/mcp' }

// Once a server is registered, its agent connects with the registration's fields, not its own copy's.
it('an agent server added to the runtime keeps its browser sign-in', () => {
  const own: McpServerConfig = { ...server, oauth: true }
  expect(pinServerConfigToRegistration(own, registrationFromAgentServer(own)).oauth).toBe(true)
})

it('an agent server added to the runtime keeps its call time limit', () => {
  const own: McpServerConfig = { ...server, tool_call_timeout_ms: 90_000 }
  expect(pinServerConfigToRegistration(own, registrationFromAgentServer(own)).tool_call_timeout_ms).toBe(90_000)
})

it('a server without browser sign-in does not get one', () => {
  expect(registrationFromAgentServer(server)).not.toHaveProperty('oauth')
})
