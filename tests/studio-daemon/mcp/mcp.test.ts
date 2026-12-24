import { afterAll, beforeAll } from 'vitest'
import { scenarioTests } from '../harness/scenario-tests'
import { startFakeMcpServer, type FakeMcpServer } from './fake-mcp-server'
import { adapterTelegramScenario, agentOAuthSignInScenario, connectTestScenario, installProgressScenario, mcpAttachCredentialsScenario, oauthConnectScenario } from './scenarios'
import { withFakeServer } from './with-fake-server'

/**
 * MCP, channel adapters, sandbox packages. The remote MCP server and its
 * OAuth authorization server are one loopback server (fake-mcp-server.ts),
 * started once for the file.
 */

let fake: FakeMcpServer
beforeAll(async () => { fake = await startFakeMcpServer() })
afterAll(async () => { await fake?.close() })

scenarioTests('mcp', [
  installProgressScenario,
  mcpAttachCredentialsScenario,
  adapterTelegramScenario,
  connectTestScenario(() => fake.url),
  oauthConnectScenario(() => fake.oauthUrl),
  agentOAuthSignInScenario(() => fake.oauthUrl),
], { backend: withFakeServer(() => fake) })
