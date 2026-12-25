import type { AgentConfig, McpEnvKeySchema, McpHeaderEnvSchema, McpServerConfig, McpServerState } from '../types/adf-v02.types'
import type { McpServerRegistration } from '../types/ipc.types'
import { isWindowsDeviceName } from './agent-file-name'

type McpCredentialSource = Pick<McpServerConfig, 'name'>

/** A server's status as the terminal app and the CLI show it. `stopped`: it starts with the first call to one of its tools. */
export function mcpStatusText(status: McpServerState['status']): string {
  return status === 'stopped' ? 'idle' : status
}

/** How a remote OAuth server's client is chosen at sign-in. */
export interface McpHttpOAuthClientOpts {
  /** Pre-registered client id (skips dynamic registration). */
  clientId?: string
  /** Scopes to request; absent = the SDK's default. */
  scopes?: string[]
  /** The owner's client file this server requires: its only client source. */
  clientFile?: string
}

/**
 * The declared file that holds a remote OAuth server's client (servers
 * without dynamic client registration), or undefined.
 */
export function ownerClientFile(reg: Pick<McpServerRegistration, 'credentialFiles'> | undefined): string | undefined {
  return reg?.credentialFiles?.find((f) => f.required)?.path
}

/** A connect factory's client options: the owner client file of the registration named like the server. */
export function ownerClientResolver(getRegs: () => McpServerRegistration[]): (cfg: Pick<McpServerConfig, 'name'>) => McpHttpOAuthClientOpts {
  return (cfg) => ({ clientFile: ownerClientFile(getRegs().find((r) => r.name === cfg.name)) })
}

/** The sign-in's client options, from the server's registration. */
export function oauthClientOpts(reg: Pick<McpServerRegistration, 'oauthClientId' | 'oauthScopes' | 'credentialFiles'> | undefined): McpHttpOAuthClientOpts {
  return { clientId: reg?.oauthClientId, scopes: reg?.oauthScopes, clientFile: ownerClientFile(reg) }
}

/**
 * Why `name` cannot name a new MCP server, or null when it can. A server's
 * name is its identity: its credentials and home folder are keyed by it, so
 * it is one portable path segment — lowercase letters, digits, "_" and "-",
 * and not a Windows device name.
 */
export function mcpServerNameProblem(name: string): string | null {
  if (!/^[a-z0-9_-]+$/.test(name)) return `Server name "${name}" may use lowercase letters, digits, "_" and "-" only.`
  if (isWindowsDeviceName(name)) return `Server name "${name}" is reserved on Windows.`
  return null
}

/** Where a server's credential `key` is stored: under the server's name, never its package. */
export function mcpCredentialRef(source: McpCredentialSource, key: string): string {
  return `mcp:${source.name}:${key}`
}

export function isSensitiveMcpHeader(header: string): boolean {
  const normalized = header.trim().toLowerCase()
  return normalized === 'authorization' ||
    normalized === 'proxy-authorization' ||
    normalized === 'x-api-key' ||
    normalized === 'api-key' ||
    normalized === 'apikey' ||
    normalized === 'x-auth-token' ||
    normalized === 'x-access-token' ||
    normalized.includes('token') ||
    normalized.includes('secret') ||
    normalized.includes('credential')
}

export function buildEnvSchemaFromKeys(
  source: McpCredentialSource,
  keys: string[],
  scope: 'agent' | 'app',
  requiredKeys: string[] = keys
): McpEnvKeySchema[] {
  const required = new Set(requiredKeys)
  return [...new Set(keys.filter(Boolean))].map((key) => ({
    key,
    scope,
    required: required.has(key) || undefined,
    credential_ref: scope === 'app' ? mcpCredentialRef(source, key) : undefined,
  }))
}

export function buildHeaderEnvSchemaFromEntries(
  source: McpCredentialSource,
  entries: Array<{ header: string; env: string }>,
  appScoped = true
): McpHeaderEnvSchema[] {
  return entries
    .filter((entry) => entry.header && entry.env)
    .map((entry) => ({
      header: entry.header,
      env: entry.env,
      required: true,
      credential_ref: appScoped ? mcpCredentialRef(source, entry.env) : undefined,
    }))
}

export function getMcpRegistrationEnvKeys(registration: McpServerRegistration): string[] {
  return [...new Set([
    ...(registration.env ?? []).map((entry) => entry.key).filter(Boolean),
    ...(registration.bearerTokenEnvVar ? [registration.bearerTokenEnvVar] : []),
    ...(registration.headerEnv ?? []).map((entry) => entry.value).filter(Boolean),
  ])]
}

export function buildMcpServerConfigFromRegistration(registration: McpServerRegistration): McpServerConfig {
  const isHttp = registration.type === 'http' || !!registration.url
  const serverCfg: McpServerConfig = {
    name: registration.name,
    transport: isHttp ? 'http' : 'stdio',
  }

  if (isHttp) {
    serverCfg.url = registration.url
    serverCfg.source = registration.url ? `http:${registration.url}` : 'http'
    const staticHeaders: Record<string, string> = {}
    for (const { key, value } of registration.headers ?? []) {
      if (key && value && !isSensitiveMcpHeader(key)) staticHeaders[key] = value
    }
    if (Object.keys(staticHeaders).length) serverCfg.headers = staticHeaders
    if (registration.headerEnv?.length) {
      serverCfg.header_env = buildHeaderEnvSchemaFromEntries(
        registration,
        registration.headerEnv.map(({ key, value }) => ({ header: key, env: value })),
        (registration.credentialStorage ?? 'app') !== 'agent'
      )
    }
    // Auth precedence: oauth ⊕ bearer_token_env_var are mutually exclusive as
    // the built config's ACTIVE transport auth — oauth wins. When oauth is set
    // we do NOT also set bearer_token_env_var, so the transport has exactly one
    // active auth mode. The bearer env var (if the entry declares one for a
    // dual-mode fallback) still surfaces via env_schema/env_keys below as a
    // user-fillable env for the paste-token path — it is just not the active auth.
    if (registration.oauth) {
      serverCfg.oauth = true
    } else if (registration.bearerTokenEnvVar) {
      serverCfg.bearer_token_env_var = registration.bearerTokenEnvVar
    }
  } else if (registration.npmPackage) {
    serverCfg.source = `npm:${registration.npmPackage}`
    serverCfg.npm_package = registration.npmPackage
  } else if (registration.pypiPackage) {
    serverCfg.source = `uvx:${registration.pypiPackage}`
    serverCfg.pypi_package = registration.pypiPackage
  } else {
    serverCfg.source = 'custom'
    serverCfg.command = registration.command
    serverCfg.args = registration.args
  }

  if (!isHttp) {
    if (registration.command) serverCfg.command = registration.command
    if (registration.args?.length) serverCfg.args = registration.args
  }

  const envKeys = getMcpRegistrationEnvKeys(registration)
  if (envKeys.length) {
    const scope = (registration.credentialStorage ?? 'app') === 'agent' ? 'agent' : 'app'
    if (scope === 'agent') serverCfg.env_keys = envKeys
    serverCfg.env_schema = buildEnvSchemaFromKeys(registration, envKeys, scope)
  }

  if (registration.toolCallTimeout) {
    serverCfg.tool_call_timeout_ms = registration.toolCallTimeout * 1000
  }

  // Registration-level run location (Settings installs default to host —
  // the user's explicit Settings choice is the trust decision). Meaningless
  // for HTTP servers, which run nowhere locally.
  if (!isHttp && registration.runLocation) {
    serverCfg.run_location = registration.runLocation
  }

  // Credential-file declarations travel to the agent config so materialization
  // and write-back work for attached servers (content stays out of settings —
  // it is captured per-agent into the identity keystore at auth/attach time).
  if (!isHttp && registration.credentialFiles?.length) {
    serverCfg.credential_files = registration.credentialFiles.map((f) => ({
      path: f.path,
      ...(f.required !== undefined ? { required: f.required } : {}),
      ...(f.writeBack !== undefined ? { write_back: f.writeBack } : {}),
    }))
  }

  return serverCfg
}

/**
 * Pin a connecting server's EXECUTABLE IDENTITY to its Settings registration.
 *
 * SECURITY: attach-mode exempts a Settings-registered, agent-visible server
 * from the per-agent `compute.host_access` check because the user's Settings
 * choice (name + source, host-approved) is the trust decision. But the host
 * grant is keyed on the registration's *source* string, and the `.adf` copy of
 * the server config is agent-writable (via `sys_update_config`). Without this
 * pinning, an agent could attach a host-approved server and then swap its
 * `command`/`args` (keeping `name`+`source`) to run arbitrary code on the host
 * with no `host_access`. So for any server whose name matches a registration,
 * the executable identity comes from the REGISTRATION, never the `.adf`:
 *   command, args, npm_package, pypi_package, source, url, transport, oauth,
 *   run_location, tool_call_timeout_ms, credential_files, headers, header_env,
 *   bearer_token_env_var, and app-scoped env_schema declarations.
 *
 * `oauth` is executable-identity-adjacent: OAuth tokens are keyed by the PINNED
 * url, so `oauth` must come from the registration (via canonical), never the
 * agent-writable `.adf` — a tampered `.adf` can't flip the auth mode or redirect
 * where tokens are minted.
 *
 * Agent-owned, non-executable state is preserved from the `.adf` connCfg:
 *   env (resolved values are merged in later), env_keys, agent-scoped
 *   env_schema entries (credentials the agent added for itself),
 *   available_tools (discovered), restricted.
 *
 * `isolated`: the agent has its own container (shouldIsolate). A registration
 * with `keepsOwnContainer` then sets no location: an isolated agent's server
 * without one runs in the agent's own container, whatever the host settings.
 *
 * Returns a new object; never mutates either input.
 */
export function pinServerConfigToRegistration(
  connCfg: McpServerConfig,
  registration: McpServerRegistration,
  isolated = false,
): McpServerConfig {
  const canonical = buildMcpServerConfigFromRegistration(registration)
  if (isolated && registration.keepsOwnContainer && canonical.run_location === 'shared') delete canonical.run_location
  // Preserve the agent's own agent-scoped env declarations; the registration
  // owns the app-scoped ones. (canonical.env_schema is app-scoped by build.)
  const agentEnvSchema = (connCfg.env_schema ?? []).filter((e) => e.scope === 'agent')
  const mergedEnvSchema = [
    ...(canonical.env_schema ?? []),
    ...agentEnvSchema.filter(
      (a) => !(canonical.env_schema ?? []).some((c) => c.key === a.key && c.scope === a.scope),
    ),
  ]
  const pinned: McpServerConfig = {
    ...canonical,
    // Agent-owned state kept from the .adf copy:
    env: connCfg.env,
    env_keys: connCfg.env_keys,
    available_tools: connCfg.available_tools,
    restricted: connCfg.restricted,
    ...(mergedEnvSchema.length ? { env_schema: mergedEnvSchema } : {}),
  }
  return pinned
}

/**
 * The Settings registration's app env with values set — what the connect
 * paths merge over the .adf env. An auth preflight merges the same, so the
 * sign-in runs with the env the server will connect with.
 */
export function registrationAppEnv(reg: Pick<McpServerRegistration, 'env'> | undefined): Record<string, string> {
  const env: Record<string, string> = {}
  for (const { key, value } of reg?.env ?? []) if (key && value) env[key] = value
  return env
}

/**
 * Suggested "Available to agents" default by location: container/http servers
 * are attachable by default; host servers are not — a host server attachable
 * by any autonomous agent is the bigger grant, so enabling it is a conscious
 * act.
 */
export function suggestedAgentVisible(reg: Pick<McpServerRegistration, 'type' | 'url' | 'runLocation'>): boolean {
  const isHttp = reg.type === 'http' || !!reg.url
  if (isHttp) return true
  return reg.runLocation !== 'host'
}

/** Effective agent-attachability of a registration (explicit choice wins, else the suggested default). */
export function isRegistrationAgentVisible(reg: McpServerRegistration): boolean {
  return reg.agentVisible ?? suggestedAgentVisible(reg)
}

/**
 * Executable-identity fields of a registration — the fields that determine
 * WHAT actually launches, including the HTTP OAuth mode. A "verified" stamp (lastVerifiedAt/version) must
 * never vouch for a config whose executable identity changed after the test,
 * so every stamp site guards on these: the modal's patch() clears the stamp
 * when one changes, and the async stamp paths (Connect success, Reconnect
 * success, managed-install version patch) compare against the tested identity
 * via sameExecutableIdentity before applying.
 */
export const MCP_EXECUTABLE_IDENTITY_FIELDS = ['type', 'url', 'command', 'args', 'npmPackage', 'pypiPackage', 'oauth'] as const

export type McpExecutableIdentity = Pick<McpServerRegistration, (typeof MCP_EXECUTABLE_IDENTITY_FIELDS)[number]>

/** Same launch and OAuth mode? Args compared by value (absent ≡ empty). */
export function sameExecutableIdentity(a: McpExecutableIdentity, b: McpExecutableIdentity): boolean {
  const argsA = a.args ?? []
  const argsB = b.args ?? []
  return a.type === b.type &&
    a.url === b.url &&
    !!a.oauth === !!b.oauth &&
    a.command === b.command &&
    a.npmPackage === b.npmPackage &&
    a.pypiPackage === b.pypiPackage &&
    argsA.length === argsB.length &&
    argsA.every((arg, i) => arg === argsB[i])
}

// Dirty-state contract for the Add/Configure form: keep `agentVisible`
// undefined until the user touches the toggle. The displayed value is
// `isRegistrationAgentVisible(draft)`, so a location flip re-suggests the
// default automatically while an explicit choice (defined) always sticks.

export interface RegistrationTestPlan {
  /** Where the connect test runs. */
  location: 'host' | 'shared container' | 'remote http'
  /** Whether the auth preflight runs during the Settings test. */
  authMode: 'run' | 'skip' | 'none'
  /** Whether provided credential-file contents are written during the test. */
  materializeFiles: boolean
  /** Human-readable caveats surfaced alongside the test result. */
  notes: string[]
}

/**
 * What the Settings "Connect" test can meaningfully verify for a registration.
 *
 * Host-located servers get the full pipeline: credential files land in the
 * real host home (the server's actual runtime store) and auth tokens persist
 * there durably. Container-located servers connect inside the shared
 * container under an ephemeral test home, so auth and credential capture are
 * deferred to per-agent attach — running them in the test would store tokens
 * in a home that is cleaned up afterwards.
 */
export function deriveRegistrationTestPlan(
  reg: McpServerRegistration,
  opts?: { hostAccessEnabled?: boolean; mcpOnHost?: boolean },
): RegistrationTestPlan {
  const isHttp = reg.type === 'http' || !!reg.url
  if (isHttp) {
    const notes = reg.oauth ? ['Interactive OAuth sign-in runs in a browser during this test.'] : []
    return { location: 'remote http', authMode: reg.oauth ? 'run' : 'none', materializeFiles: false, notes }
  }
  // The owner accepted MCP servers on this computer (and Host access is on):
  // host unless the container was chosen (shouldContainerize).
  if (opts?.mcpOnHost && opts.hostAccessEnabled && reg.runLocation !== 'shared') {
    return { location: 'host', authMode: reg.auth ? 'run' : 'none', materializeFiles: true, notes: [] }
  }
  if (reg.runLocation === 'host') {
    // The Connect test must honor the app-wide host-access disable, exactly
    // like actual routing does — otherwise it would spawn on the host while
    // the modal tells the user the server "will be containerized until host
    // access is enabled". Any falsy value (absent key included) counts as
    // disabled, matching shouldContainerize's `!settings.hostAccessEnabled`.
    // When disabled, the test runs in the shared container instead.
    if (!opts?.hostAccessEnabled) {
      const notes = ['Host access is disabled app-wide — this test ran in the shared container. Turn on Host access in Settings → Compute to test on the host.']
      if (reg.auth) notes.push('Authorization for containerized servers happens per-agent when an agent attaches this server.')
      return { location: 'shared container', authMode: reg.auth ? 'skip' : 'none', materializeFiles: false, notes }
    }
    return {
      location: 'host',
      authMode: reg.auth ? 'run' : 'none',
      materializeFiles: true,
      notes: [],
    }
  }
  const notes: string[] = []
  if (reg.auth) notes.push('Authorization for containerized servers happens per-agent when an agent attaches this server.')
  if (reg.credentialFiles?.length) notes.push('Credential files for containerized servers are captured per-agent at attach; this test verifies the package launches and lists tools.')
  return { location: 'shared container', authMode: reg.auth ? 'skip' : 'none', materializeFiles: false, notes }
}

/**
 * Transition-based sync of compute.hostApproved with Settings registrations.
 *
 * The user's explicit run-location choice in Settings IS the host-trust
 * decision, so:
 *  - a registration that appears with (or switches to) runLocation 'host'
 *    adds its name to the approved list;
 *  - a registration that switches away from 'host' — or is deleted while
 *    host-located — removes its name.
 *
 * Only *transitions* are acted on: names the user added or removed manually
 * in Settings → Compute are left alone (manual edits win).
 */
/** The recorded source identity of a registration (mirrors buildMcpServerConfigFromRegistration). */
export function registrationSourceIdentity(reg: McpServerRegistration): string {
  if (reg.type === 'http' || reg.url) return reg.url ? `http:${reg.url}` : 'http'
  if (reg.npmPackage) return `npm:${reg.npmPackage}`
  if (reg.pypiPackage) return `uvx:${reg.pypiPackage}`
  return 'custom'
}

export interface HostApprovalState {
  approved: string[]
  /** name → source identity recorded at approval time (host-grant squat guard). */
  sources: Record<string, string>
}

export function reconcileHostApprovedRegistrations(
  prev: McpServerRegistration[],
  next: McpServerRegistration[],
  approved: string[],
  approvedSources?: Record<string, string>,
): HostApprovalState {
  const result = [...approved]
  const sources: Record<string, string> = { ...(approvedSources ?? {}) }
  const prevByName = new Map(prev.filter((r) => r.name).map((r) => [r.name, r]))
  const nextByName = new Map(next.filter((r) => r.name).map((r) => [r.name, r]))

  const add = (name: string, reg: McpServerRegistration) => {
    if (!result.includes(name)) result.push(name)
    sources[name] = registrationSourceIdentity(reg)
  }
  const remove = (name: string) => {
    const i = result.indexOf(name)
    if (i >= 0) result.splice(i, 1)
    delete sources[name]
  }

  for (const [name, reg] of nextByName) {
    const before = prevByName.get(name)
    const wasHost = before?.runLocation === 'host'
    const isHost = reg.runLocation === 'host' && reg.type !== 'http'
    if (isHost && !wasHost) add(name, reg)
    else if (!isHost && wasHost) remove(name)
    // Still-host registration whose package changed: refresh the recorded source
    else if (isHost && wasHost && result.includes(name)) sources[name] = registrationSourceIdentity(reg)
  }
  for (const [name, reg] of prevByName) {
    if (!nextByName.has(name) && reg.runLocation === 'host') remove(name)
  }
  return { approved: result, sources }
}

/**
 * The server a tool name (`mcp_<server>_<tool>`) belongs to. Names can prefix
 * each other (`mcp_git_hub_x` fits `git` and `git_hub`): the server that lists
 * the tool owns it, else the longest name. Not for approval: see restrictingMcpServer.
 */
export function mcpToolServer<S extends { name: string; available_tools?: ReadonlyArray<{ name: string }> }>(toolName: string, servers: readonly S[]): S | undefined {
  const fits = servers.filter((s) => toolName.startsWith(`mcp_${s.name}_`)).sort((a, b) => b.name.length - a.name.length)
  return fits.find((s) => s.available_tools?.some((t) => toolName === `mcp_${s.name}_${t.name}`)) ?? fits[0]
}

/** Sealed OAuth token store purpose — `mcp:<name>:oauth`. */
const MCP_OAUTH_PURPOSE_RE = /^mcp:[^:]+:oauth$/
/** Credential-file purposes — `mcp:<name>:file:<declared path>`. */
const MCP_CREDENTIAL_FILE_PURPOSE_RE = /^mcp:[^:]+:file:/

/**
 * MCP runtime-managed identity purposes: sealed OAuth token stores
 * (`mcp:<name>:oauth`) and materialized credential files
 * (`mcp:<name>:file:<path>`). These are written and read ONLY by the
 * main-process MCP connect/refresh machinery. Agent access is LOCKED BY OWNER
 * POLICY by default — no agent writes (set_identity poisoning) and no code
 * reads (get_identity exfiltration), regardless of the row's code_access flag
 * — but this is a policy lock, not a capability wall: see
 * mcpRuntimeIdentityAccess for the sovereignty-track unlock semantics. Plain
 * env-credential rows (`mcp:<name>:<KEY>`) are deliberately NOT matched — those
 * stay legitimately code-readable for the agent's own sys_code.
 */
export function isReservedMcpRuntimePurpose(purpose: string): boolean {
  return MCP_OAUTH_PURPOSE_RE.test(purpose) || MCP_CREDENTIAL_FILE_PURPOSE_RE.test(purpose)
}

/** Whether `key` of a server names what the runtime keeps for it, not a variable: whatever the server's name is. */
export function isMcpRuntimeKey(serverName: string, key: string): boolean {
  return isReservedMcpRuntimePurpose(`mcp:${serverName}:${key}`) || /(?:^|:)(?:oauth$|file:)/.test(key)
}

/** The parts of a remote server's address that can hold a key: names only. */
export function mcpUrlKeyParts(url: string | undefined): string[] {
  try {
    const u = new URL(url ?? '')
    return [...(u.username || u.password ? ['user'] : []), ...new Set(u.search ? [...u.searchParams.keys()].map(name => `query ${name}`) : [])]
  } catch {
    return []
  }
}

/** Why a remote server's address cannot be used, without the address, or null. */
export function mcpUrlProblem(url: string | undefined): string | null {
  return mcpUrlKeyParts(url).includes('user')
    ? 'The address of this server contains a user name or password, which ADF does not send. Remove it from the address and use a token or a header instead.'
    : null
}

/** A server's address for people and logs: without what can hold a key. */
export function shownMcpUrl(url: string | undefined): string {
  if (!url) return '(none)'
  try {
    const u = new URL(url)
    return `${u.origin}${u.pathname}${u.search || u.username || u.password ? ' (the rest is hidden)' : ''}`
  } catch {
    return '(not a valid address)'
  }
}

/**
 * A server's env credentials among its `mcp:<name>:*` rows (`byKey` keyed by
 * what follows `prefix`): its sealed OAuth token and credential files share
 * the prefix and never leave the runtime.
 */
export function mcpEnvCredentialsOnly<T>(prefix: string, byKey: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(byKey).filter(([key]) => !isReservedMcpRuntimePurpose(prefix + key)))
}

/** The config with the server attached; as it is when it has one by that name. */
export function withMcpServer(config: AgentConfig, entry: McpServerConfig): AgentConfig {
  const servers = config.mcp?.servers ?? []
  return { ...config, mcp: { ...(config.mcp ?? {}), servers: servers.some(s => s.name === entry.name) ? servers : [...servers, entry] } }
}

/** The config without the server. */
export function withoutMcpServer(config: AgentConfig, name: string): AgentConfig {
  return { ...config, mcp: { ...(config.mcp ?? {}), servers: (config.mcp?.servers ?? []).filter(s => s.name !== name) } }
}
