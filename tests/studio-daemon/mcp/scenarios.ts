import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { agentEvents, pushed, storedChat, storedConfig, storedKeys } from '../harness/checks'
import type { Scenario, ScenarioContext } from '../harness/scenario'
import { FAKE_MCP_TOOL, FAKE_SECRETS } from './fake-mcp-server'

/**
 * Settings → MCP, channel adapters, sandbox packages: the renderer's call
 * sequence for each flow. Nothing reaches the network: installs use package names the installers refuse before npm runs and a sandbox
 * package already in the manifest; the remote MCP server is on loopback
 * (fake-mcp-server.ts); the Telegram adapter is attached to a stopped agent
 * with a fake bot token, so nothing connects to Telegram (the fence would
 * fail the run if anything tried).
 */

type Progress = { package?: string; status?: string }
const progress = (pkg: string, status: string) => (p: unknown) => (p as Progress)?.package === pkg && (p as Progress)?.status === status

/** A sandbox package "already installed": the manifest the sandbox service reads (no npm). */
function preinstallSandboxPackage(ctx: ScenarioContext, name: string, version: string): void {
  const dir = join(ctx.env.userDataDir, 'sandbox-packages')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'sandbox-packages-manifest.json'), JSON.stringify({ packages: { [name]: { name, version, installedAt: 0, size_mb: 0.1 } } }, null, 2))
}

const INVALID_NAME = 'Error: Invalid npm package name: not a package!'

export const installProgressScenario: Scenario = {
  name: 'install-progress',
  description: 'Sandbox, MCP and adapter package installs: the install progress pushes and the answers, for an installed package and for names the installers refuse.',
  fixtures: [],
  quietMs: 500,
  async run(ctx) {
    preinstallSandboxPackage(ctx, 'left-pad', '1.3.0')
    expect(await ctx.invoke(IPC.SANDBOX_LIST_INSTALLED)).toMatchObject({ packages: [{ name: 'left-pad', version: '1.3.0' }] })
    expect(await ctx.invoke(IPC.SANDBOX_CHECK_MISSING, [{ name: 'left-pad', version: '1.3.0' }, { name: 'lodash', version: '4.17.21' }]))
      .toMatchObject({ missing: [{ name: 'lodash', version: '4.17.21' }] })
    expect(await ctx.invoke(IPC.SANDBOX_INSTALL_PACKAGES, [{ name: 'left-pad', version: '1.3.0' }, { name: 'not a package!', version: '1.0.0' }]))
      .toMatchObject({ results: { 'left-pad': { success: true, version: '1.3.0' }, 'not a package!': { success: false, error: INVALID_NAME } } })
    await ctx.waitForPush(IPC.SANDBOX_INSTALL_PROGRESS, 'left-pad installed', progress('left-pad', 'installed'))
    await ctx.waitForPush(IPC.SANDBOX_INSTALL_PROGRESS, 'the refused name failed', progress('not a package!', 'error'))

    expect(await ctx.refused(IPC.MCP_INSTALL_PACKAGE, { package: '', name: 'empty' })).toMatchObject({ error: expect.stringMatching(/^Invalid arguments: /) })
    expect(await ctx.refused(IPC.MCP_INSTALL_PACKAGE, { package: 'not a package!', name: 'bad' })).toMatchObject({ error: INVALID_NAME })
    await ctx.waitForPush(IPC.MCP_INSTALL_PROGRESS, 'the refused npm name failed', progress('not a package!', 'error'))
    expect(await ctx.invoke(IPC.MCP_LIST_INSTALLED)).toMatchObject({ packages: [] })
    await ctx.invoke(IPC.MCP_UNINSTALL_PACKAGE, { package: '@acme/never-installed' })

    expect(await ctx.refused(IPC.ADAPTER_INSTALL_PACKAGE, { package: 'not a package!' })).toMatchObject({ error: INVALID_NAME })
    await ctx.waitForPush(IPC.ADAPTER_INSTALL_PROGRESS, 'the refused adapter name failed', progress('not a package!', 'error'))
    expect(await ctx.invoke(IPC.ADAPTER_LIST_INSTALLED)).toMatchObject({ packages: [] })
  },
  check(run) {
    const failed = { package: 'not a package!', status: 'error', error: INVALID_NAME }
    expect(pushed(run, IPC.SANDBOX_INSTALL_PROGRESS)).toMatchObject([{ package: 'left-pad', status: 'installed' }, failed])
    expect(pushed(run, IPC.MCP_INSTALL_PROGRESS)).toMatchObject([failed])
    expect(pushed(run, IPC.ADAPTER_INSTALL_PROGRESS)).toMatchObject([failed])
  },
}

export const mcpAttachCredentialsScenario: Scenario = {
  name: 'mcp-attach-credentials',
  description: 'Attach an npm MCP server to a stopped agent, store and read its credential, list the files using it, check sign-in state, then detach it.',
  fixtures: [{ name: 'agent-1' }, { name: 'agent-2' }],
  quietMs: 500,
  reveals: (remote) => (remote ? [] : [[IPC.MCP_CREDENTIAL_GET, 'mcp-secret']]),
  async run(ctx) {
    const { filePath } = ctx.agent('agent-2')
    const serverName = 'acme'
    await ctx.invoke(IPC.SETTINGS_SET, { trackedDirectories: [ctx.env.agentsDir] })
    const serverConfig = { name: serverName, type: 'npm', npmPackage: '@acme/server', envKeys: ['API_KEY'] }
    expect(await ctx.invoke(IPC.MCP_ATTACH_SERVER, { filePath, serverConfig })).toMatchObject({ alreadyAttached: false })
    expect(await ctx.invoke(IPC.MCP_ATTACH_SERVER, { filePath, serverConfig })).toMatchObject({ alreadyAttached: true })
    expect(await ctx.refused(IPC.MCP_ATTACH_SERVER, { filePath, serverConfig: { name: '' } })).toMatchObject({ error: expect.stringMatching(/^Invalid arguments: /) })
    // A second credential on the same agent, which neither save nor detach may touch.
    await ctx.invoke(IPC.MCP_CREDENTIAL_SET, { filePath, serverName: 'other', envKey: 'KEY', value: 'other-secret' })
    await ctx.invoke(IPC.MCP_CREDENTIAL_SET, { filePath, serverName, envKey: 'API_KEY', value: 'mcp-secret' })
    expect(await ctx.invoke(IPC.MCP_CREDENTIAL_GET, { filePath, serverName })).toMatchObject({ credentials: { API_KEY: ctx.remote ? '__redacted__' : 'mcp-secret' } })
    expect(await ctx.invoke(IPC.MCP_CREDENTIAL_LIST_FILES, { serverName })).toMatchObject({ files: [{ filePath, hasCredentials: true, populatedKeys: ['API_KEY'] }] })
    expect(await ctx.invoke(IPC.MCP_OAUTH_STATUS, { name: serverName, url: 'https://mcp.example.test/mcp' })).toMatchObject({ signedIn: false, hasClient: false })
    expect(await ctx.invoke(IPC.MCP_OAUTH_STATUS, { name: serverName })).toMatchObject({ byName: true })
    await ctx.invoke(IPC.MCP_OAUTH_SIGNOUT, { name: serverName })
    expect(await ctx.invoke(IPC.MCP_GET_SERVER_STATUS)).toMatchObject({ servers: [] })
    expect(await ctx.refused(IPC.MCP_RESTART_SERVER, { name: serverName })).toMatchObject({ error: 'No MCP manager active' })
    // Attached once, whatever the second attach and the refused one did.
    expect(readConfig(filePath).mcp?.servers).toMatchObject([{ name: serverName }])
    await ctx.invoke(IPC.MCP_DETACH_SERVER, { filePath, serverName })
    expect((await ctx.invoke<{ credentials: unknown }>(IPC.MCP_CREDENTIAL_GET, { filePath, serverName })).credentials).toEqual({})
    expect(await ctx.invoke(IPC.MCP_CREDENTIAL_LIST_FILES, { serverName })).toMatchObject({ files: [] })
  },
  check(run) {
    expect((storedConfig(run, 'agent-2').mcp as Mcp | undefined)?.servers ?? []).toEqual([])
    expect(Object.keys(storedKeys(run, 'agent-2'))).toEqual(['mcp:other:KEY'])
    expect(storedKeys(run, 'agent-1')).toEqual({})
  },
}

type Mcp = { servers?: unknown[] }
/** The config of an agent file as stored now. */
function readConfig(filePath: string): { mcp?: Mcp; adapters?: Record<string, unknown> } {
  const db = new Database(filePath, { readonly: true, fileMustExist: true })
  try {
    return JSON.parse((db.prepare('SELECT config_json FROM adf_config').get() as { config_json: string }).config_json) as { mcp?: Mcp; adapters?: Record<string, unknown> }
  } finally {
    db.close()
  }
}

export const adapterTelegramScenario: Scenario = {
  name: 'adapter-telegram',
  description: 'Connect Telegram to a stopped agent with a fake bot token (no network), read it back, attach again, restart and logs while stopped, then detach.',
  fixtures: [{ name: 'agent-1' }, { name: 'agent-2' }],
  quietMs: 500,
  reveals: (remote) => (remote ? [] : [[IPC.ADAPTER_CREDENTIAL_GET, '123456:fake-token']]),
  async run(ctx) {
    const { filePath } = ctx.agent('agent-2')
    const adapterType = 'telegram'
    const envKey = 'TELEGRAM_BOT_TOKEN'
    await ctx.invoke(IPC.SETTINGS_SET, { trackedDirectories: [ctx.env.agentsDir] })
    const config = { enabled: true, policy: { dm: 'allowlist', allow_from: ['424242'] } }
    expect(await ctx.invoke(IPC.ADAPTER_ATTACH, { filePath, adapterType, config })).toMatchObject({ enabled: true })
    await ctx.invoke(IPC.ADAPTER_CREDENTIAL_SET, { filePath, adapterType, envKey, value: '123456:fake-token' })
    const read = await ctx.invoke<{ credentials: unknown; storedKeys: string[] }>(IPC.ADAPTER_CREDENTIAL_GET, { filePath, adapterType })
    expect(read.credentials).toEqual(ctx.remote ? {} : { [envKey]: '123456:fake-token' })
    expect(read.storedKeys).toEqual([envKey])
    expect(await ctx.invoke(IPC.ADAPTER_CREDENTIAL_LIST_FILES, { adapterType })).toMatchObject({ files: [{ filePath, hasCredentials: true, populatedKeys: [envKey] }] })
    // A second attach keeps the policy the owner set.
    expect(await ctx.invoke(IPC.ADAPTER_ATTACH, { filePath, adapterType, config: { enabled: true } })).toMatchObject({ alreadyAttached: true, enabled: true })
    expect(readConfig(filePath).adapters?.[adapterType]).toMatchObject(config)
    expect(await ctx.invoke(IPC.ADAPTER_GET_STATUS)).toMatchObject({ adapters: [], perAgent: [] })
    expect(await ctx.invoke(IPC.ADAPTER_GET_LOGS, { type: adapterType, filePath })).toMatchObject({ logs: [], running: false })
    expect(await ctx.refused(IPC.ADAPTER_RESTART, { type: adapterType, filePath })).toMatchObject({ error: expect.stringMatching(/^That agent is not running/) })
    expect(await ctx.refused(IPC.ADAPTER_RESTART, { type: adapterType })).toMatchObject({ error: expect.stringMatching(/^No agent is open/) })
    await ctx.invoke(IPC.ADAPTER_DETACH, { filePath, adapterType })
    expect(await ctx.invoke(IPC.ADAPTER_CREDENTIAL_GET, { filePath, adapterType })).toMatchObject({ storedKeys: [] })
    // A second connect after the detach: the agent has no Telegram entry, the given config is written.
    expect(await ctx.invoke(IPC.ADAPTER_ATTACH, { filePath, adapterType, config: { enabled: false } })).toMatchObject({ enabled: false })
  },
  check(run) {
    const { adapters } = storedConfig(run, 'agent-2') as { adapters: Record<string, { enabled: boolean; policy?: { allow_from?: string[] } }> }
    expect(adapters.telegram.enabled).toBe(false)
    expect(adapters.telegram.policy?.allow_from ?? []).toEqual([])
    expect(storedKeys(run, 'agent-2')).toEqual({})
  },
}

/** The connect test and the probe against a remote MCP server on loopback; its URL is given when the test registers it. */
export function connectTestScenario(serverUrl: () => string): Scenario {
  const tools = [{ name: FAKE_MCP_TOOL.name, description: FAKE_MCP_TOOL.description, input_schema: FAKE_MCP_TOOL.inputSchema }]
  return {
    name: 'mcp-connect-test',
    description: 'Settings → MCP "Connect" (the registration test) and the probe against a remote MCP server on loopback.',
    fixtures: [],
    quietMs: 500,
    async run(ctx) {
      const url = serverUrl()
      expect(await ctx.invoke(IPC.MCP_REGISTRATION_TEST, { registration: { id: 'fake', name: 'fake', type: 'http', url } }))
        .toMatchObject({ success: true, tools, location: 'remote http', authRan: false, oauthRan: false, serverVersion: '1.2.3' })
      expect(await ctx.invoke(IPC.MCP_PROBE_SERVER, { name: 'fake', transport: 'http', url })).toMatchObject({ success: true, tools })
      expect(await ctx.refused(IPC.MCP_PROBE_SERVER, { name: 'fake', transport: 'http' }))
        .toMatchObject({ tools: [], error: 'Invalid arguments: HTTP probes require url; stdio probes require command.' })
      expect(await ctx.refused(IPC.MCP_REGISTRATION_TEST, { registration: { name: '' } })).toMatchObject({ tools: [], error: expect.stringMatching(/^Invalid arguments: /) })
    },
  }
}

/** Remote mode opens no page without a click: the question names the page's host and the daemon's. */
const oauthShows = (remote: boolean) => (remote ? ['dialog.showMessageBox', 'shell.openExternal'] : ['shell.openExternal'])
function expectSignInPage(run: Parameters<NonNullable<Scenario['check']>>[0], ctx: ScenarioContext, serverUrl: string): void {
  const { host } = new URL(serverUrl)
  const opened = new URL(String(run.local.find((c) => c.api === 'shell.openExternal')!.args[0]))
  expect(opened.origin + opened.pathname).toBe(`https://${host}/authorize`)
  if (!ctx.remote) return
  expect(run.local.find((c) => c.api === 'dialog.showMessageBox')!.args[0]).toMatchObject({
    message: `Open a sign-in page on ${host}?`,
    detail: expect.stringContaining(ctx.remoteAddress),
    buttons: ['Open page', 'Cancel'],
    cancelId: 1,
  })
}

/**
 * Settings → MCP "Sign in & Connect" on an OAuth remote: the authorization
 * page opens in the browser (on this computer without a click), the sign-in
 * lands in the app-level token store, and sign-out clears it. The browser is
 * with-fake-server.ts's (completeFakeAuthorization).
 */
export function oauthConnectScenario(serverUrl: () => string): Scenario {
  return {
    name: 'mcp-oauth-connect',
    description: 'Sign in to an OAuth MCP server from Settings → MCP: the authorization page opens, the token is stored app-wide, sign-out clears it.',
    fixtures: [],
    quietMs: 500,
    secrets: FAKE_SECRETS,
    shows: oauthShows,
    async run(ctx) {
      const url = serverUrl()
      const name = 'fake-oauth'
      const status = () => ctx.invoke(IPC.MCP_OAUTH_STATUS, { name, url })
      expect(await status()).toMatchObject({ signedIn: false, hasClient: false })
      expect(await ctx.invoke(IPC.MCP_REGISTRATION_TEST, { registration: { id: 'fake-oauth', name, type: 'http', url, oauth: true } }))
        .toMatchObject({ success: true, tools: [{ name: FAKE_MCP_TOOL.name }], authRan: true, oauthRan: true })
      expect(await status()).toMatchObject({ signedIn: true, hasClient: true })
      await ctx.invoke(IPC.MCP_OAUTH_SIGNOUT, { name })
      expect(await status()).toMatchObject({ signedIn: false, hasClient: false })
    },
    check: (run, ctx) => expectSignInPage(run, ctx, serverUrl()),
  }
}

/**
 * An agent's own MCP OAuth sign-in: agent-1 has an OAuth MCP server whose
 * first connect (at start, no executor) fails signed out; it calls
 * mcp_restart, the runtime asks for `mcp_oauth_signin` (approved from the
 * approvals panel), and the authorization page opens in the browser from the
 * `mcp_oauth_authorize` request on the client session's approvals
 * (mcp/oauth-authorize.ts). The server then connects.
 */
export function agentOAuthSignInScenario(serverUrl: () => string): Scenario {
  type Snapshot = { pending?: Array<{ id: string; filePath: string; toolName?: string }> }
  const asks = (toolName: string) => (p: unknown) => (p as Snapshot)?.pending?.find((e) => e.toolName === toolName)
  return {
    name: 'agent-mcp-oauth',
    description: 'agent-1 reconnects its OAuth MCP server (mcp_restart): the owner approves the sign-in, the authorization page opens, the server connects.',
    // Read when the run starts: the fake server's URL is known by then.
    get fixtures() {
      return [{ name: 'agent-1' as const, enableTools: ['mcp_restart'], mcpServers: [{ name: 'docs', transport: 'http', url: serverUrl(), oauth: true, source: `http:${serverUrl()}` }] }]
    },
    llm: (req) => {
      if (req.isPreflight) return { text: 'ok' }
      if (req.last?.role === 'tool') return { text: 'Reconnected.' }
      return { toolCalls: [{ name: 'mcp_restart', arguments: { name: 'docs' } }] }
    },
    quietMs: 1000,
    secrets: FAKE_SECRETS,
    held: ['agent-1'],
    // It connects twice, the first time signed out; `check` has the exact list.
    repeats: [IPC.MCP_SERVER_STATUS_CHANGED],
    // Tried at the load, signed out.
    warnings: ['agent-1 status'],
    shows: oauthShows,
    async run(ctx) {
      const { filePath } = ctx.agent('agent-1')
      await ctx.invoke(IPC.FILE_OPEN, { filePath })
      await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: true })
      const turn = ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Reconnect docs.', filePath })
      const signIn = asks('mcp_oauth_signin')
      const entry = signIn(await ctx.waitForPush(IPC.APPROVALS_CHANGED, 'the sign-in asks for approval', (p) => !!signIn(p)))!
      expect(entry.filePath).toBe(filePath)
      await ctx.invoke(IPC.APPROVALS_RESOLVE, { filePath: entry.filePath, approvalId: entry.id, approved: true })
      await turn
      await ctx.invoke(IPC.MCP_OAUTH_SIGNOUT, { name: 'docs' })
    },
    check(run, ctx) {
      expectSignInPage(run, ctx, serverUrl())
      expect(agentEvents(run)).toEqual([
        'context system_prompt', 'state thinking', 'usage estimate', 'usage', 'state tool_use', 'call mcp_restart',
        'state awaiting_approval', 'approval asked mcp_oauth_signin', 'approval given', 'state tool_use',
        'state awaiting_approval', 'approval asked mcp_oauth_authorize', 'approval settled', 'state tool_use', 'result mcp_restart',
        // The server's tools are new to the agent.
        'context system_prompt',
        'state thinking', 'usage estimate', 'text "Reconnected."', 'usage', 'turn "Reconnected."', 'state idle',
      ])
      // The daemon raised the page as its own request, and nothing stays pending.
      const snapshots = pushed<Snapshot>(run, IPC.APPROVALS_CHANGED)
      expect(snapshots.some((s) => asks('mcp_oauth_authorize')(s))).toBe(true)
      expect(snapshots.at(-1)!.pending).toEqual([])
      // The restart ends the connection tried at the load. Its first connect is refused for want of a sign-in, the second follows it.
      expect(pushed(run, IPC.MCP_SERVER_STATUS_CHANGED)).toMatchObject(['stopped', 'connecting', 'connecting', 'connected'].map((status) => ({ name: 'docs', status, toolCount: status === 'connected' ? 1 : 0 })))
      expect(JSON.parse(run.llm.at(-1)!.last!.text)).toMatchObject({ success: true, name: 'docs', tools_discovered: 1 })
      expect(storedChat(run, 'agent-1').at(-1)).toBe('assistant "Reconnected."')
    },
  }
}
