import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// BackgroundAgentManager (the module under test) reaches into electron on
// import (safeStorage / app paths). The gate helper itself is Electron-free;
// this minimal mock only satisfies the module-load side effects.
vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-bg-oauth-gate-${process.pid}`)
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-bg-oauth-gate', getVersion: () => '0.0.0-test' },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s, 'utf-8'),
      decryptString: (b: Buffer) => b.toString('utf-8'),
    },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import {
  BackgroundAgentManager,
  maybeGateBackgroundOAuthSignIn,
  type McpHttpOAuthSignInRunner,
} from '../../../src/main/runtime/background-agent-manager'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { RuntimeGate } from '../../../src/main/runtime/runtime-gate'
import type { McpOAuthProviderFactory } from '../../../src/main/services/mcp-client-manager'
import type { SettingsService } from '../../../src/main/services/settings.service'
import type { McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { AgentKeystoreOAuthStore } from '../../../src/main/services/mcp-oauth-store'
import type { McpOAuthRecord } from '../../../src/main/services/mcp-oauth.types'

const HTTP_URL = 'https://mcp.example.com/sse'

/** Agent-store stub: `get` yields the configured record (or throws to model a locked envelope). */
function makeAgentStore(get: () => Promise<McpOAuthRecord | undefined>): AgentKeystoreOAuthStore {
  return { get } as unknown as AgentKeystoreOAuthStore
}

/** Executor stub whose requestApproval resolves to the given decision. */
function makeExecutor(approved: boolean) {
  return { requestApproval: vi.fn(async () => approved) }
}

describe('maybeGateBackgroundOAuthSignIn', () => {
  const httpOAuthBase = { serverName: 'remote-y', url: HTTP_URL, oauth: true, transport: 'http' as const }

  it('approved gate runs the injected runner and passes the sign-in context through', async () => {
    const executor = makeExecutor(true)
    const agentStore = makeAgentStore(async () => undefined)
    const signIn = vi.fn<McpHttpOAuthSignInRunner>(async () => true)

    await maybeGateBackgroundOAuthSignIn({
      ...httpOAuthBase,
      executor,
      agentStore,
      signIn,
      oauthClient: { clientId: 'client-123', scopes: ['read', 'write'], clientFile: 'client.json' },
    })

    // Synthetic 'mcp_oauth_signin' approval → canAlwaysApprove:false (no
    // misleading "Always approve", no phantom tool persisted).
    expect(executor.requestApproval).toHaveBeenCalledWith(
      'mcp_oauth_signin',
      { server: 'remote-y', url: HTTP_URL },
      { canAlwaysApprove: false },
    )
    expect(signIn).toHaveBeenCalledTimes(1)
    expect(signIn).toHaveBeenCalledWith({
      serverName: 'remote-y',
      url: HTTP_URL,
      oauth: { clientId: 'client-123', scopes: ['read', 'write'], clientFile: 'client.json' },
      agentStore,
    })
  })

  it('denied gate does NOT run the runner', async () => {
    const executor = makeExecutor(false)
    const signIn = vi.fn<McpHttpOAuthSignInRunner>(async () => true)

    await maybeGateBackgroundOAuthSignIn({
      ...httpOAuthBase,
      executor,
      agentStore: makeAgentStore(async () => undefined),
      signIn,
    })

    expect(executor.requestApproval).toHaveBeenCalledTimes(1)
    expect(signIn).not.toHaveBeenCalled()
  })

  it('no live executor → no prompt and no runner (initial-startup connect)', async () => {
    const signIn = vi.fn<McpHttpOAuthSignInRunner>(async () => true)

    await maybeGateBackgroundOAuthSignIn({
      ...httpOAuthBase,
      executor: null,
      agentStore: makeAgentStore(async () => {
        throw new Error('agentStore.get must not be consulted without a live executor')
      }),
      signIn,
    })

    expect(signIn).not.toHaveBeenCalled()
  })

  it('non-oauth / non-http server → gate skipped entirely', async () => {
    const executor = makeExecutor(true)
    const signIn = vi.fn<McpHttpOAuthSignInRunner>(async () => true)
    const agentStore = makeAgentStore(async () => {
      throw new Error('agentStore.get must not be consulted for a non-oauth server')
    })

    // stdio transport
    await maybeGateBackgroundOAuthSignIn({
      serverName: 's', url: undefined, oauth: false, transport: 'stdio',
      executor, agentStore, signIn,
    })
    // http but no oauth flag
    await maybeGateBackgroundOAuthSignIn({
      serverName: 's', url: HTTP_URL, oauth: false, transport: 'http',
      executor, agentStore, signIn,
    })

    expect(executor.requestApproval).not.toHaveBeenCalled()
    expect(signIn).not.toHaveBeenCalled()
  })

  it('already-stored token → skipped without prompting', async () => {
    const executor = makeExecutor(true)
    const signIn = vi.fn<McpHttpOAuthSignInRunner>(async () => true)

    await maybeGateBackgroundOAuthSignIn({
      ...httpOAuthBase,
      executor,
      agentStore: makeAgentStore(async () => ({ tokens: { access_token: 'x' } } as unknown as McpOAuthRecord)),
      signIn,
    })

    expect(executor.requestApproval).not.toHaveBeenCalled()
    expect(signIn).not.toHaveBeenCalled()
  })

  it('no injected runner → silent (today\'s behavior), no prompt', async () => {
    const executor = makeExecutor(true)

    await maybeGateBackgroundOAuthSignIn({
      ...httpOAuthBase,
      executor,
      agentStore: makeAgentStore(async () => undefined),
      signIn: undefined,
    })

    expect(executor.requestApproval).not.toHaveBeenCalled()
  })

  it('locked envelope (agentStore.get throws) → gate skipped, connect fails plainly', async () => {
    const executor = makeExecutor(true)
    const signIn = vi.fn<McpHttpOAuthSignInRunner>(async () => true)

    await maybeGateBackgroundOAuthSignIn({
      ...httpOAuthBase,
      executor,
      agentStore: makeAgentStore(async () => { throw new Error('credentials envelope is locked') }),
      signIn,
    })

    expect(executor.requestApproval).not.toHaveBeenCalled()
    expect(signIn).not.toHaveBeenCalled()
  })
})

describe('BackgroundAgentManager OAuth connect provider', () => {
  const managers: BackgroundAgentManager[] = []
  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      try { await manager.stopAll() } catch { /* best effort */ }
      manager.dispose()
    }
    RuntimeGate._resetForTests()
  })

  it('gives the provider the registration\'s client file, so a missing client fails instead of registering one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-bg-oauth-client-'))
    const filePath = join(dir, 'bg-oauth.adf')
    createHeadlessAgent({ filePath, name: 'bg-oauth', provider: new MockLLMProvider(), createOptions: { start_in_state: 'hibernate' } }).dispose()
    const reg = { id: 'r', name: 'remote', type: 'http', url: HTTP_URL, oauth: true, credentialFiles: [{ path: 'client.json', required: true }] }
    const settings = {
      get: (key: string) => (key === 'mcpServers' ? [reg] : undefined),
      getProvider: (id: string) => ({ id: id || 'mock', type: 'anthropic', name: 'mock-provider', apiKey: 'test-key' }),
    } as unknown as SettingsService
    const manager = new BackgroundAgentManager(settings, '', {})
    managers.push(manager)
    expect(await manager.startAgent(filePath)).toBe(true)

    const mcpManager = manager.getAgent(filePath)!.assembledAgent.mcpManager
    const factory = (mcpManager as unknown as { oauthProviderFactory: McpOAuthProviderFactory }).oauthProviderFactory
    const provider = factory({ name: 'remote', transport: 'http', url: HTTP_URL, oauth: true } as McpServerConfig)!
    await expect(provider.clientInformation()).rejects.toThrow('client.json is not stored. Choose it again in ADF Studio Settings → MCP Servers.')
  })
})
