import { shouldIsolate } from '../../services/container-routing'
import type { AgentNetworks } from '../../services/agent-network'
/**
 * mcp_install — Install an MCP server package or attach a custom server.
 *
 * Pulls double duty:
 * - Package-based: provide package + type ('npm' or 'pypi')
 * - Custom: provide package (command) + type 'custom' + args
 *
 * Optionally stores credentials in the agent's identity keystore
 * so they're available at connection time via resolveMcpEnvVars.
 */

import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Tool } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import type { McpServerConfig } from '../../../shared/types/adf-v02.types'
import { buildEnvSchemaFromKeys, buildHeaderEnvSchemaFromEntries } from '../../services/mcp-spawn-utils'
import { isSensitiveMcpHeader, buildMcpServerConfigFromRegistration, isRegistrationAgentVisible, mcpServerNameProblem, mcpToolServer } from '../../../shared/utils/mcp-config'
import type { McpServerRegistration } from '../../../shared/types/ipc.types'
import { DOCS_GUIDES_URL } from '../../../shared/constants/adf-defaults'
import { captureCredentialFile } from '../../services/mcp-credential-files'
import { mcpCredentialOwner } from '../../services/mcp-server-home'
import { toolIsRestricted } from '../../../shared/utils/tool-declarations'
import { saveAgentChange } from './config-restrictions'

/** Result of a connect attempt, reported back by the runtime's connect callback. */
export interface McpConnectOutcome {
  toolsDiscovered: number
  /** Where the server actually ran: 'host' | 'shared container' | 'isolated container' | 'remote http' */
  location?: string
  /** Why host was requested but the server was containerized anyway */
  hostDenied?: string
  /** Last connection error from the MCP manager */
  error?: string
  /** Recent stderr lines from the server process */
  stderrTail?: string[]
}

const InputSchema = z.object({
  package: z.string().optional().describe('Package name (npm/pypi) or command path (custom). E.g. "@modelcontextprotocol/server-github", "garmin-mcp", "node"'),
  type: z.enum(['npm', 'pypi', 'custom', 'http']).default('npm').describe('Package type: npm, pypi, custom, or http'),
  url: z.string().url().optional().describe('Streamable HTTP MCP URL. Required when type=http.'),
  name: z.string().optional().describe('Server name. Auto-derived from package if not provided. Required for custom type.'),
  args: z.array(z.string()).optional().describe('Command arguments (mainly for custom type)'),
  host: z.boolean().optional().describe('Run on host instead of container. Default false. Requires agent compute.host_access AND the app-wide "Host access" switch (ADF Studio → Settings → Compute).'),
  env_keys: z.array(z.string()).optional().describe('Environment variable names the server needs (e.g. ["GITHUB_PERSONAL_ACCESS_TOKEN"])'),
  env: z.record(z.string()).optional().describe('Credential values to store in agent identity (e.g. { "API_KEY": "sk-..." }). Stored as mcp:<name>:<key>. Values reach the server process VERBATIM — ~ is NOT expanded inside env values (unlike credential_files paths). When a value is a file path that must match a credential_files entry, declare BOTH as the same absolute runtime path.'),
  headers: z.record(z.string()).optional().describe('Static HTTP headers for type=http. Do not include secret values unless they should be stored in agent config.'),
  header_env: z.array(z.object({ header: z.string(), env: z.string() })).optional().describe('HTTP headers populated from credential env keys, e.g. [{ "header": "X-API-Key", "env": "API_KEY" }].'),
  bearer_token_env_var: z.string().optional().describe('Env key whose value should be sent as Authorization: Bearer <value> for type=http.'),
  auth: z.boolean().optional().describe('Run the server once for interactive auth (OAuth, etc.) before connecting. The auth command runs in the same container the server will run in (or on the host for host-routed servers), so stored tokens persist where the server reads them; OAuth loopback callback ports are auto-forwarded from the host browser into the container. Opens a browser for the user to authorize. Sign-in is complete only when the auth command exits after storing its token; in Studio the user sees a dialog until then and can cancel it.'),
  auth_args: z.array(z.string()).optional().describe('Extra arguments to pass to the server during the auth preflight (e.g. ["auth"] for servers that have a dedicated auth subcommand).'),
  auth_port: z.number().int().min(1).max(65535).optional().describe('Host loopback port to forward into the container during the auth preflight (for OAuth callbacks with a fixed redirect port). Usually unnecessary — the port is auto-detected from the auth URL redirect_uri.'),
  credential_files: z.array(z.object({
    path: z.string().min(1).describe('Path in the server\'s runtime filesystem, e.g. "~/.config/google-drive-mcp/gcp-oauth.keys.json". ~ expands to the server\'s home (agent-scoped in containers).'),
    required: z.boolean().optional().describe('Connect fails plainly when the keystore has no copy. Default false.'),
    write_back: z.boolean().optional().describe('Capture the file into the identity keystore after a successful auth preflight (tokens). Default true.'),
    content: z.string().optional().describe('Optional file content to store NOW in the identity keystore (sealed). Plain text, or base64 with encoding="base64". Never persisted in config.'),
    encoding: z.enum(['utf8', 'base64']).optional().describe('How to decode `content`. Default utf8.'),
  })).optional().describe('File-shaped credentials (OAuth client keys, token stores). Content lives sealed in the identity keystore, is materialized into the server\'s filesystem before every spawn, and token files are captured back after auth — so grants survive container rebuilds and travel with the .adf.'),
})

/** Derive a short server name from a package string. */
function deriveName(pkg: string, type: string): string {
  if (type === 'custom') return pkg.replace(/[^a-z0-9_]/gi, '_').toLowerCase()
  if (/^@playwright\/mcp(?:@[^/]+)?$/.test(pkg)) return 'playwright'
  // npm: @modelcontextprotocol/server-github → github
  const base = type === 'http'
    ? (() => { try { return new URL(pkg).hostname } catch { return pkg } })()
    : pkg.includes('/') ? pkg.split('/').pop()! : pkg
  return base
    .replace(/^(mcp-server-|server-|mcp-)/, '')
    .replace(/(-mcp|-server)$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
}

export class McpInstallTool implements Tool {
  readonly name = 'mcp_install'
  readonly description =
    'Install an MCP server package, attach a custom server, or connect a Streamable HTTP MCP server. ' +
    'A server is identified by its name. If the name is configured in ADF Studio Settings and available to agents, ' +
    'this tool ATTACHES that registration instead of installing a fresh copy — the user\'s configuration, credentials, and authorization come along; when those credentials are kept in Settings, the user signs it in there (auth and credential_files are refused). ' +
    'Without a name, the package\'s (or URL\'s) registration is attached when exactly one exists; when several do, pass the name of the one you want. ' +
    'Pass a name nobody uses to install your own copy with your own credentials — one package can be installed several times under different names (e.g. one per account). ' +
    'Names use lowercase letters, digits, "_" and "-", and are fixed once installed: to rename, install under the new name, supply its credentials, and uninstall the old one. ' +
    'Provide package (name or command) for npm/pypi/custom, or url for type=http. ' +
    'Optionally pass env with credential values to store in agent identity, and credential_files for file-shaped credentials (OAuth keys/token stores) that are kept sealed in the keystore and materialized where the server runs. ' +
    'Set host=true to run on host (requires host_access). ' +
    'For an OAuth remote (type=http) that has no stored token yet, attaching it opens a browser for the user to sign in before it connects — only in the interactive (Studio) runtime; a headless/background runtime instead reports how to sign in. ' +
    'For the agent\'s visible persistent browser, prefer the maintained @playwright/mcp package; it attaches to ADF-owned Chromium. ' +
    'New tools are discovered immediately, enabled and visible, and protected by human approval. ' +
    'Use mcp_restart to reconnect if discovery is delayed.'
  readonly inputSchema = InputSchema
  readonly category = 'system' as const

  constructor(
    private readonly networks: AgentNetworks,
    private onServerInstalled?: (name: string, options?: { auth?: boolean; authArgs?: string[]; authPort?: number }) => Promise<McpConnectOutcome | void> | McpConnectOutcome | void,
    /** Settings registrations for attach mode; absent = attach unavailable in this runtime. */
    private getRegistrations?: () => McpServerRegistration[],
    /** The agent uses a local registration that the owner made available to agents. `start`: nothing else starts it now. */
    private onAttached?: (name: string, start: boolean) => void,
  ) {}

  /**
   * The Settings registration this install request attaches, if any. The
   * name is the identity: a request that names a registration attaches it,
   * and one that names anything else installs its own copy. Without a name,
   * the package's (or URL's) registration is the default when exactly one
   * exists; several are `ambiguous` and the caller must name one.
   */
  private findMatchingRegistration(parsed: z.infer<typeof InputSchema>, derivedName: string): { reg?: McpServerRegistration; ambiguous?: McpServerRegistration[] } {
    const regs = (this.getRegistrations?.() ?? []).filter((r) => r.name)
    if (parsed.name) return { reg: regs.find((r) => r.name === parsed.name) }
    const sameSource = regs.filter((r) =>
      (parsed.package !== undefined && (r.npmPackage === parsed.package || r.pypiPackage === parsed.package)) ||
      (parsed.url !== undefined && r.url === parsed.url))
    if (sameSource.length > 1) return { ambiguous: sameSource }
    return { reg: sameSource[0] ?? regs.find((r) => r.name === derivedName) }
  }

  private attached(registration: McpServerRegistration, start: boolean): void {
    if (registration.type === 'http' || registration.url) return
    try {
      this.onAttached?.(registration.name, start)
    } catch (err) {
      // The connect then says that the server is not allowed.
      console.error(`[mcp_install] "${registration.name}":`, err instanceof Error ? err.message : err)
    }
  }

  async execute(input: unknown, workspace: AdfWorkspace): Promise<ToolResult> {
    const parsed = input as z.infer<typeof InputSchema>
    const { type, args, host, env_keys, env, auth, auth_args, auth_port, headers, header_env, bearer_token_env_var } = parsed
    const pkg = parsed.package ?? parsed.url ?? ''

    // Custom type requires a name
    if (type === 'custom' && !parsed.name) {
      return { content: JSON.stringify({ success: false, error: 'Custom servers require a name.' }), isError: true }
    }
    if (type !== 'http' && !parsed.package) {
      return { content: JSON.stringify({ success: false, error: 'Package is required for npm, pypi, and custom servers.' }), isError: true }
    }
    if (type === 'http' && !parsed.url) {
      return { content: JSON.stringify({ success: false, error: 'HTTP servers require a url.' }), isError: true }
    }
    const sensitiveStaticHeaders = Object.keys(headers ?? {}).filter(isSensitiveMcpHeader)
    if (sensitiveStaticHeaders.length) {
      return {
        content: JSON.stringify({
          success: false,
          error: `Secret-bearing HTTP headers must use header_env or bearer_token_env_var: ${sensitiveStaticHeaders.join(', ')}`
        }),
        isError: true
      }
    }

    let serverName = parsed.name ?? deriveName(pkg, type)
    const config = workspace.getAgentConfig()
    const save = (): ToolResult | null => {
      const { error } = saveAgentChange(workspace, config, { authorized: (input as { _authorized?: boolean })._authorized === true })
      return error ? { content: JSON.stringify({ success: false, name: serverName, error }), isError: true } : null
    }

    // --- Attach mode: prefer a Settings registration over a fresh install ---
    // A server the user already configured (env, auth, run location) is the
    // better artifact than a fresh npm copy with none of that.
    const { reg: attachReg, ambiguous } = this.findMatchingRegistration(parsed, serverName)
    if (ambiguous) {
      const names = ambiguous.map((r) => `"${r.name}"`).join(', ')
      return { content: JSON.stringify({
        success: false,
        error: `"${pkg}" is configured in ADF Studio Settings more than once: ${names}. ` +
          `Pass name to attach one (e.g. mcp_install with name ${names.split(', ')[0]}), or a new name to install your own copy.`,
      }), isError: true }
    }
    if (attachReg && !isRegistrationAgentVisible(attachReg)) {
      return { content: JSON.stringify({
        success: false,
        error: `"${attachReg.name}" is registered in ADF Studio Settings but not made available to agents — ` +
          'ask your principal to enable "Available to agents" on it (Settings → MCP Servers), then retry. ' +
          'Installing a separate copy would duplicate the user\'s configured server without its credentials.',
      }), isError: true }
    }
    if (attachReg) serverName = attachReg.name

    // The visible browser is per-agent by design. Installing its MCP server
    // therefore opts the agent into an isolated browser-enabled container so
    // the CDP endpoint never accidentally targets the shared compute runtime.
    const effectivePkg = attachReg ? (attachReg.npmPackage ?? attachReg.pypiPackage ?? pkg) : pkg
    const browserMcp = (attachReg ? !!attachReg.npmPackage : type === 'npm') && (
      effectivePkg === '@modelcontextprotocol/server-puppeteer'
      || /^@playwright\/mcp(?:@[^/]+)?$/.test(effectivePkg)
    )
    if (browserMcp && !host && !(attachReg?.runLocation === 'host')) {
      config.compute = { ...config.compute, enabled: true, browser: true }
    }

    // A server whose credentials the app stores is signed in from Settings
    // only: every agent that attaches it uses that one sign-in, so no agent
    // may replace it — not with credential files, nor with a sign-in of its own.
    if (attachReg && mcpCredentialOwner(attachReg, config.id).kind === 'app' &&
      (auth === true || parsed.credential_files?.some((f) => f.content !== undefined))) {
      return { content: JSON.stringify({
        success: false,
        error: `"${serverName}" keeps its credentials in ADF Studio Settings, shared by every agent that attaches it — an agent cannot sign it in or set its credential files. ` +
          'Ask your principal to sign in from Settings → MCP Servers, or install your own copy under a new name and sign that in.',
      }), isError: true }
    }

    // Its sign-in is the one the owner set up.
    if (attachReg && ((auth_args && JSON.stringify(auth_args) !== JSON.stringify(attachReg.authArgs)) || (auth_port !== undefined && auth_port !== attachReg.authPort))) {
      return { content: JSON.stringify({
        success: false,
        error: `"${serverName}" is configured in ADF Studio Settings, and auth_args and auth_port are set there. Leave them out, or ask your principal to change them in Settings → MCP Servers.`,
      }), isError: true }
    }

    // Check if already installed
    if (!config.mcp) config.mcp = { servers: [] }
    const existing = config.mcp.servers.find((s) => s.name === serverName)
    if (existing) {
      if (attachReg) this.attached(attachReg, auth !== true)
      // Already installed: a bare re-install is a no-op, but nothing requested
      // is ever silently dropped —
      //  - `env` / `credential_files` apply to the existing server (the
      //    documented recovery route for locked-then-unlocked envelopes and
      //    for re-supplying credentials after a path change),
      //  - `auth: true` re-runs the auth preflight + reconnect (the way to
      //    re-authorize an existing server without uninstalling it).
      const wantsAuth = auth === true
      const hasEnvUpdate = !!env && Object.keys(env).length > 0
      const credFiles = parsed.credential_files ?? []
      if (!hasEnvUpdate && !credFiles.length && !wantsAuth) {
        return { content: JSON.stringify({
          success: true, already_installed: true, name: serverName,
          message: `Server "${serverName}" is already installed — nothing changed. Pass env/credential_files to update credentials, or auth:true to re-run its auth flow.`,
        }), isError: false }
      }
      const storedKeys: string[] = []
      if (hasEnvUpdate) {
        const envelopeState = workspace.getEnvelopeState('credentials')
        if (envelopeState === 'locked' || envelopeState === 'foreign') {
          return { content: JSON.stringify({
            success: false, already_installed: true, name: serverName, configured: true,
            error: `Credentials envelope is ${envelopeState} in this runtime — refusing to store env credential(s) ` +
              `${Object.keys(env!).join(', ')} in plaintext. Make the owner identity available on this runtime ` +
              `(adf identity restore or adf identity unlock), open the agent again, then retry.`,
          }), isError: true }
        }
        for (const [key, value] of Object.entries(env!)) {
          workspace.setIdentity(`mcp:${serverName}:${key}`, value)
          storedKeys.push(key)
        }
        const merged = new Set([...(existing.env_keys ?? []), ...storedKeys])
        existing.env_keys = [...merged]
        const agentSchema = buildEnvSchemaFromKeys(existing, [...merged], 'agent')
        existing.env_schema = [...(existing.env_schema ?? []).filter((e) => !merged.has(e.key)), ...agentSchema]
      }
      const sealedFiles: string[] = []
      if (credFiles.length) {
        // Merge declarations by path onto the existing server, then seal any
        // inline content — same shape as a fresh install, minus config rebuild.
        const declared = credFiles.map((f) => ({
          path: f.path,
          ...(f.required !== undefined ? { required: f.required } : {}),
          ...(f.write_back !== undefined ? { write_back: f.write_back } : {}),
        }))
        existing.credential_files = [
          ...(existing.credential_files ?? []).filter((e) => !declared.some((d) => d.path === e.path)),
          ...declared,
        ]
        for (const f of credFiles) {
          if (f.content === undefined) continue
          try {
            const buf = Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8')
            captureCredentialFile(
              { setIdentitySealed: (purpose, value) => workspace.setIdentitySealed(purpose, value) },
              existing, f.path, buf, new Date().toISOString(),
            )
            sealedFiles.push(f.path)
          } catch (err) {
            save() // declarations + env applied so far still persist
            return { content: JSON.stringify({
              success: false, already_installed: true, name: serverName, configured: true,
              ...(storedKeys.length ? { stored_keys: storedKeys } : {}),
              ...(sealedFiles.length ? { credential_files_sealed: sealedFiles } : {}),
              error: err instanceof Error ? err.message : String(err),
            }), isError: true }
          }
        }
      }
      const refused = save()
      if (refused) return refused
      if (!wantsAuth) {
        return { content: JSON.stringify({
          success: true, already_installed: true, credentials_updated: true, name: serverName,
          ...(storedKeys.length ? { stored_keys: storedKeys } : {}),
          ...(sealedFiles.length ? { credential_files_sealed: sealedFiles } : {}),
          message: `Credentials updated for installed server "${serverName}". Call mcp_restart("${serverName}") to apply them to the running server.`,
        }), isError: false }
      }
      // auth: true — re-run the auth preflight + reconnect through the runtime
      // callback (it materializes credential files, runs the interactive flow,
      // captures token write-backs, then reconnects and rediscovers tools).
      let outcome: McpConnectOutcome | undefined
      try {
        outcome = (await this.onServerInstalled?.(serverName, {
          auth: true, authArgs: auth_args, authPort: auth_port,
        })) ?? undefined
      } catch (error) {
        return { content: JSON.stringify({
          success: false, already_installed: true, name: serverName, configured: true,
          ...(storedKeys.length ? { stored_keys: storedKeys } : {}),
          ...(sealedFiles.length ? { credential_files_sealed: sealedFiles } : {}),
          error: error instanceof Error ? error.message : String(error),
          message: `Re-authorization of "${serverName}" did not complete. The server registration and any credentials stored above persist — fix the error, then retry mcp_install with auth:true, or call mcp_restart("${serverName}").`,
        }), isError: true }
      }
      const updatedCfg = workspace.getAgentConfig()
      const updatedSrv = updatedCfg.mcp?.servers?.find((s) => s.name === serverName)
      const reauthTools = outcome?.toolsDiscovered ?? updatedSrv?.available_tools?.length ?? 0
      return { content: JSON.stringify({
        success: true, already_installed: true, reauthorized: true, name: serverName,
        tools_discovered: reauthTools,
        ...(storedKeys.length ? { stored_keys: storedKeys } : {}),
        ...(sealedFiles.length ? { credential_files_sealed: sealedFiles } : {}),
        ...(reauthTools === 0 && outcome?.error ? { connection_error: outcome.error } : {}),
        message: reauthTools > 0
          ? `Server "${serverName}" re-authorized and reconnected — ${reauthTools} tools available.`
          : `Server "${serverName}" auth flow ran but no tools were discovered. ${outcome?.error ? `Last error: ${outcome.error}` : `Call mcp_restart("${serverName}") to retry the connect.`}`,
      }), isError: false }
    }

    // A new server's name names its credentials and home folder.
    const nameProblem = mcpServerNameProblem(serverName)
    if (nameProblem) {
      return { content: JSON.stringify({ success: false, error: `${nameProblem} Pass a name that does.` }), isError: true }
    }

    // Validate host access — attach mode is exempt: the registration's host
    // location is the USER's Settings trust decision (name+source approved),
    // not an agent-requested host grant.
    if (!attachReg && type !== 'http' && host && !config.compute?.host_access) {
      return { content: JSON.stringify({
        success: false,
        error: 'Host access not enabled for this agent (compute.host_access is false). ' +
          'Options: (a) install without host=true — the server runs in the compute container instead; ' +
          '(b) grant yourself host access via sys_update_config by setting compute.host_access to true (your principal will see an approval prompt). ' +
          'Host execution additionally requires the app-wide "Host access" switch in ADF Studio → Settings → Compute, which only your principal can turn on. ' +
          `Compute guide: ${DOCS_GUIDES_URL}/compute.md`,
      }), isError: true }
    }

    // Build McpServerConfig — attach mode derives it from the registration
    // (env schema, headers, run location, credential-file declarations all
    // come along); fresh installs build it from the call.
    const serverConfig: McpServerConfig = attachReg
      ? buildMcpServerConfigFromRegistration(attachReg)
      : {
          name: serverName,
          transport: type === 'http' ? 'http' : 'stdio',
          run_location: host ? 'host' : undefined,
        }

    if (!attachReg) switch (type) {
      case 'npm':
        serverConfig.npm_package = pkg
        serverConfig.source = `npm:${pkg}`
        break
      case 'pypi':
        serverConfig.pypi_package = pkg
        serverConfig.source = `uvx:${pkg}`
        serverConfig.command = 'uvx'
        serverConfig.args = args ?? [pkg]
        break
      case 'custom':
        serverConfig.command = pkg
        serverConfig.args = args
        serverConfig.source = 'custom'
        break
      case 'http':
        serverConfig.url = parsed.url
        serverConfig.source = `http:${parsed.url}`
        serverConfig.headers = headers
        serverConfig.header_env = header_env?.length
          ? buildHeaderEnvSchemaFromEntries(serverConfig, header_env, false)
          : undefined
        serverConfig.bearer_token_env_var = bearer_token_env_var
        break
    }

    const allDeclaredEnvKeys = new Set(env_keys ?? [])
    for (const entry of header_env ?? []) {
      if (entry.env) allDeclaredEnvKeys.add(entry.env)
    }
    if (bearer_token_env_var) allDeclaredEnvKeys.add(bearer_token_env_var)

    if (!attachReg && allDeclaredEnvKeys.size) {
      serverConfig.env_schema = buildEnvSchemaFromKeys(serverConfig, [...allDeclaredEnvKeys], 'agent')
      serverConfig.env_keys = env_keys
    }

    let credentialCaptureError: string | undefined
    const sealedCredentialFiles: string[] = []

    // Store credential values in agent identity if provided. A credentials
    // envelope that exists but cannot be opened in this runtime (locked /
    // foreign) must NEVER degrade to plaintext writes — same discipline as
    // credential files (sealed-or-fail). 'absent' means a legacy pre-envelope
    // file: plaintext is that file's existing storage contract, keep it.
    if (env) {
      const envelopeState = workspace.getEnvelopeState('credentials')
      if (envelopeState === 'locked' || envelopeState === 'foreign') {
        credentialCaptureError =
          `Credentials envelope is ${envelopeState} in this runtime — refusing to store env credential(s) ` +
          `${Object.keys(env).join(', ')} in plaintext. Make the owner identity available on this runtime ` +
          `(adf identity restore or adf identity unlock), open the agent again, then reinstall or use set_identity.`
      } else {
        const allKeys = new Set(allDeclaredEnvKeys)
        for (const [key, value] of Object.entries(env)) {
          workspace.setIdentity(`mcp:${serverName}:${key}`, value)
          allKeys.add(key)
        }
        // Ensure env_keys includes all keys with stored values. Attach mode
        // appends agent-scoped entries without discarding the registration's
        // (app-scoped) schema.
        const agentSchema = buildEnvSchemaFromKeys(serverConfig, [...allKeys], 'agent')
        serverConfig.env_keys = [...new Set([...(attachReg ? serverConfig.env_keys ?? [] : []), ...allKeys])]
        serverConfig.env_schema = attachReg
          ? [...(serverConfig.env_schema ?? []).filter((e) => !allKeys.has(e.key)), ...agentSchema]
          : agentSchema
      }
    }

    // Credential files: persist the DECLARATION (path/required/write_back only)
    // on the server config; inline `content` is sealed into the identity
    // keystore and never lands in config or tool results.
    if (parsed.credential_files?.length) {
      const declared = parsed.credential_files.map((f) => ({
        path: f.path,
        ...(f.required !== undefined ? { required: f.required } : {}),
        ...(f.write_back !== undefined ? { write_back: f.write_back } : {}),
      }))
      // Attach mode: merge with the registration's declarations by path.
      const existing = (serverConfig.credential_files ?? []).filter((e) => !declared.some((d) => d.path === e.path))
      serverConfig.credential_files = [...existing, ...declared]
      for (const f of parsed.credential_files) {
        if (f.content === undefined) continue
        try {
          const buf = Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8')
          captureCredentialFile(
            { setIdentitySealed: (purpose, value) => workspace.setIdentitySealed(purpose, value) },
            serverConfig, f.path, buf, new Date().toISOString(),
          )
          sealedCredentialFiles.push(f.path)
        } catch (err) {
          // Don't clobber an earlier env-credential refusal — first error wins.
          credentialCaptureError ??= err instanceof Error ? err.message : String(err)
          break
        }
      }
    }

    // Append to config
    config.mcp.servers.push(serverConfig)
    const refused = save()
    if (refused) return refused
    if (attachReg) this.attached(attachReg, false)

    // Connect the server and discover tools (awaited so tools are ready when we return)
    let discoveredTools = 0
    let connectionError: string | undefined = credentialCaptureError
    let outcome: McpConnectOutcome | undefined
    try {
      // Attach mode inherits the registration's declared auth flow unless the
      // caller explicitly overrides it — an unauthorized server completes its
      // OAuth at attach time, in the same place it will run. One whose
      // credentials the app stores is signed in from Settings only.
      if (!connectionError) outcome = (await this.onServerInstalled?.(serverName, {
        auth: auth ?? (attachReg && mcpCredentialOwner(attachReg, config.id).kind === 'app' ? undefined : attachReg?.auth),
        authArgs: auth_args ?? attachReg?.authArgs,
        authPort: auth_port ?? attachReg?.authPort,
      })) ?? undefined
      // Re-read config to get discovered tools count
      const updated = workspace.getAgentConfig()
      const srv = updated.mcp?.servers?.find((s) => s.name === serverName)
      discoveredTools = outcome?.toolsDiscovered ?? srv?.available_tools?.length ?? 0
    } catch (error) {
      connectionError = error instanceof Error ? error.message : String(error)
    }
    const saved = workspace.getAgentConfig()
    const asks = saved.tools?.some((t) => mcpToolServer(t.name, saved.mcp?.servers ?? [])?.name === serverName && toolIsRestricted(t.name, saved))
    const discovered = `${discoveredTools} tools discovered and enabled${asks ? ', and protected by human approval' : ''}.`

    // Report where the server actually ran, not where the caller asked it to run
    const isHttpServer = serverConfig.transport === 'http'
    const wantsHost = attachReg ? serverConfig.run_location === 'host' : !!host
    const location = outcome?.location
      ?? (isHttpServer ? 'remote http' : wantsHost ? 'host' : (shouldIsolate(config, this.networks.get(config.id)) ? 'isolated container' : 'shared container'))
    if (connectionError) {
      return {
        content: JSON.stringify({
          success: false,
          configured: true,
          name: serverName,
          type,
          source: serverConfig.source,
          location,
          tools_discovered: 0,
          // What survived the failure — so a timed-out install (e.g. an auth
          // flow the user never completed) needs no forensic re-inspection of
          // config, keystore, tasks, and logs to learn what persisted.
          persisted: {
            registration: true,
            ...(serverConfig.env_keys?.length ? { env_keys: serverConfig.env_keys } : {}),
            ...(sealedCredentialFiles.length ? { credential_files_sealed: sealedCredentialFiles } : {}),
          },
          error: connectionError,
          message: `Server "${serverName}" was saved but could not become ready. Its registration${sealedCredentialFiles.length ? ', sealed credential files,' : ''} and stored credentials persist (nothing was rolled back). Fix the runtime error, then call mcp_restart("${serverName}") to reconnect — or re-run mcp_install with auth:true to retry an interactive auth flow.`,
        }),
        isError: true,
      }
    }
    const failureDetail = [
      outcome?.hostDenied ? `Host execution was denied (${outcome.hostDenied}), so the command ran in the ${location} where host paths may not exist.` : '',
      outcome?.error ? `Last error: ${outcome.error}` : '',
    ].filter(Boolean).join(' ')
    return {
      content: JSON.stringify({
        success: true,
        name: serverName,
        type: attachReg ? attachReg.type ?? 'npm' : type,
        source: serverConfig.source,
        location,
        ...(attachReg ? { attached_existing: true } : {}),
        tools_discovered: discoveredTools,
        env_keys: serverConfig.env_keys,
        ...(outcome?.hostDenied ? { host_denied: outcome.hostDenied } : {}),
        ...(discoveredTools === 0 && outcome?.error ? { connection_error: outcome.error } : {}),
        ...(discoveredTools === 0 && outcome?.stderrTail?.length ? { stderr_tail: outcome.stderrTail } : {}),
        message: discoveredTools > 0
          ? attachReg
            ? `Attached existing server "${serverName}" configured in ADF Studio Settings (${location}). ${discovered}`
            : `Server "${serverName}" installed (${location}). ${discovered}`
          : `Server "${serverName}" ${attachReg ? 'attached from Settings' : 'configured'} (${location}) but no tools discovered. ${failureDetail || 'The server may need correct args, credentials, or a restart to connect.'}`,
      }),
      isError: false,
    }
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }
}
