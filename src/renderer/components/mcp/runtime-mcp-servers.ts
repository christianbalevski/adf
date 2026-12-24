import type { AdfApi } from '../../../preload/api'
import type { McpServerConfig } from '../../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../shared/types/ipc.types'
import { pinServerConfigToRegistration, reconcileHostApprovedRegistrations, sameExecutableIdentity } from '../../../shared/utils/mcp-config'
import { agentServerPlacement, registrationPlacement, type McpLocation, type RuntimeHostApproval } from '../../../shared/utils/mcp-host-placement'
import { invalidateConfigCaches } from '../../utils/config-caches'
import { writeSettings } from '../settings/settings-save'
import { bundledServerFor } from './McpAddServerModal'

type BundledServers = { npmPackage: string; version: string }[] | undefined

/**
 * The server this app ships that a new managed registration launches
 * (bundledServerFor: the runtime's catalog shape, on the host): saving it
 * downloads nothing. Undefined: install the npm/pypi package as before.
 */
export function builtInManagedServer(
  reg: McpServerRegistration,
  bundledServers: BundledServers,
  hostAccessEnabled: boolean | undefined,
  mcpOnHost: boolean | undefined,
): { npmPackage: string; version: string } | undefined {
  if (!reg.managed || reg.type === 'uvx' || reg.type === 'pip') return undefined
  return bundledServerFor(reg, bundledServers, hostAccessEnabled, mcpOnHost)
}

/**
 * Download a new managed registration's package. Resolves the installed
 * version; undefined when there is nothing to install or it failed (the
 * install progress events carry the reason).
 */
export async function installManagedMcpPackage(api: AdfApi, reg: McpServerRegistration): Promise<string | undefined> {
  if (!reg.managed) return undefined
  const isPython = reg.type === 'uvx' || reg.type === 'pip'
  const pkg = isPython ? reg.pypiPackage : reg.npmPackage
  if (!pkg) return undefined
  try {
    const result = isPython
      ? await api?.installPythonMcpPackage({ package: pkg, name: reg.name })
      : await api?.installMcpPackage({ package: pkg, name: reg.name })
    return result?.success ? result.installed?.version : undefined
  } catch {
    return undefined
  }
}

async function writeOrThrow(api: AdfApi, patch: Record<string, unknown>): Promise<void> {
  const outcome = await writeSettings(patch, api)
  if (!outcome.ok) throw new Error(outcome.error)
  invalidateConfigCaches()
}

/**
 * The literal header values of an agent's HTTP server, each with the key it is
 * stored under in the agent's identity. Any of them can be a secret, whatever
 * the header's name, so none is written to settings. `key` is absent for an
 * Authorization value beside a bearer token variable: as a header variable it
 * would replace that token.
 */
export function literalHeaders(srv: McpServerConfig): { header: string; value: string; key?: string }[] {
  if (srv.transport !== 'http') return []
  const taken = new Set([
    ...(srv.env_keys ?? []),
    ...(srv.env_schema ?? []).map((entry) => entry.key),
    ...(srv.header_env ?? []).map((entry) => entry.env),
    ...Object.keys(srv.env ?? {}),
    srv.bearer_token_env_var,
  ])
  return Object.entries(srv.headers ?? {}).filter(([header, value]) => header && value).map(([header, value]) => {
    if (srv.bearer_token_env_var && header.toLowerCase() === 'authorization') return { header, value }
    const base = `HEADER_${header.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
    let key = base
    for (let n = 2; taken.has(key); n++) key = `${base}_${n}`
    taken.add(key)
    return { header, value, key }
  })
}

/**
 * A new Settings registration from an agent's own server, so the user can fill
 * in shared credentials in Settings. The agent file is not trusted: a host
 * location is left out (copiedRunLocation decides it), and so are the fields a
 * server of this transport does not use. A server with credential files or
 * literal headers keeps its credentials per agent: this agent goes on using
 * its own, and no other agent gets them.
 */
export function registrationFromAgentServer(srv: McpServerConfig): McpServerRegistration {
  const isHttp = srv.transport === 'http'
  const headers = literalHeaders(srv)
  const credentialFiles = isHttp ? [] : srv.credential_files ?? []
  const headerEnv = [
    // First, as at connect: a header the server maps to a variable wins.
    ...headers.flatMap(({ header, key }) => (key ? [{ key: header, value: key }] : [])),
    ...(isHttp ? srv.header_env ?? [] : []).map((entry) => ({ key: entry.header, value: entry.env })),
  ]
  const appKeys: string[] = []
  const schema = srv.env_schema ?? []
  for (const entry of schema) {
    if (entry.scope === 'app' && entry.key) appKeys.push(entry.key)
  }
  // Legacy fallback: if no schema, we don't know scope — seed env_keys
  // as empty app entries so the user can decide in Settings.
  if (!schema.length && srv.env_keys?.length) {
    for (const k of srv.env_keys) appKeys.push(k)
  }

  const regType: 'npm' | 'uvx' | 'custom' | 'http' = isHttp
    ? 'http'
    : srv.npm_package
    ? 'npm'
    : srv.pypi_package ? 'uvx' : 'custom'

  return {
    id: 'mcp:' + Math.random().toString(36).slice(2, 8),
    name: srv.name,
    type: regType,
    ...(isHttp ? {
      ...(srv.url ? { url: srv.url } : {}),
      ...(srv.oauth ? { oauth: true } : {}),
      ...(headerEnv.length ? { headerEnv } : {}),
      ...(srv.bearer_token_env_var ? { bearerTokenEnvVar: srv.bearer_token_env_var } : {}),
    } : {
      ...(srv.npm_package ? { npmPackage: srv.npm_package } : {}),
      ...(srv.pypi_package ? { pypiPackage: srv.pypi_package } : {}),
      ...(srv.command ? { command: srv.command } : {}),
      ...(srv.args?.length ? { args: [...srv.args] } : {}),
      ...(srv.run_location === 'shared' ? { runLocation: 'shared' as const } : {}),
      ...(credentialFiles.length ? {
        credentialFiles: credentialFiles.map((f) => ({
          path: f.path,
          ...(f.required !== undefined ? { required: f.required } : {}),
          ...(f.write_back !== undefined ? { writeBack: f.write_back } : {}),
        })),
      } : {}),
    }),
    ...(credentialFiles.length || headers.length ? { credentialStorage: 'agent' as const } : {}),
    ...(srv.tool_call_timeout_ms ? { toolCallTimeout: srv.tool_call_timeout_ms / 1000 } : {}),
    env: appKeys.map((k) => ({ key: k, value: '' })),
  }
}

/**
 * Where the copy runs. It applies to every agent with a server by this name,
 * and must move none of them onto the host:
 *  - a server pinned to the container stays pinned;
 *  - 'host' is kept only when it runs there now, the owner approved this
 *    package under this name, and no other agent has the name;
 *  - another agent may have pinned its server to the container, which the
 *    copy overrides: while every unpinned server runs on the host, it is pinned.
 */
function copiedRunLocation(
  srv: McpServerConfig,
  reg: McpServerRegistration,
  runsOn: McpLocation,
  sharedName: boolean,
  runtime: RuntimeHostApproval,
): 'host' | 'shared' | undefined {
  if (reg.runLocation) return reg.runLocation
  if (sharedName) return runtime.mcpOnHost && runtime.hostAccessEnabled ? 'shared' : undefined
  const choseHost = (srv.run_location ?? (srv.host_requested ? 'host' : undefined)) === 'host'
  const approved = registrationPlacement({ ...reg, runLocation: 'host' }, { ...runtime, mcpOnHost: false }).runsOnHost
  return choseHost && runsOn === 'Host' && approved ? 'host' : undefined
}

const LOCATION_TEXT: Record<McpLocation, string> = {
  Host: 'on the host',
  Shared: 'in the shared container',
  Isolated: "in this agent's own container",
}

const pathKey = (path: string): string => path.replace(/\\/g, '/').toLowerCase()

/**
 * "Add to runtime": copy an agent's own server into the runtime's settings.
 * From then on every agent with a server by this name connects with the copy.
 * `confirm` is asked first when that changes something for the owner; false
 * from it (and from here) means nothing was added.
 */
export async function addAgentServerToRuntime(api: AdfApi, srv: McpServerConfig, opts: {
  compute: { enabled?: boolean; host_access?: boolean } | undefined
  isolatedWorkspace: boolean
  /** The agent's file; null for a template, which has no identity to store a value in. */
  filePath: string | null
  bundledServers: BundledServers
  confirm: (notes: string[]) => Promise<boolean>
}): Promise<boolean> {
  const { filePath, confirm } = opts
  const settings = await api.getSettings()
  refuseRegisteredName((settings.mcpServers as McpServerRegistration[] | undefined) ?? [], srv.name)
  const { files } = await api.listMcpCredentialFiles({ serverName: srv.name })
  const others = files.filter((f) => !filePath || pathKey(f.filePath) !== pathKey(filePath))

  const runtime: RuntimeHostApproval = {
    isolatedWorkspace: opts.isolatedWorkspace,
    hostAccessEnabled: settings.compute?.hostAccessEnabled === true,
    hostApproved: settings.compute?.hostApproved ?? [],
    hostApprovedSources: settings.compute?.hostApprovedSources,
    mcpOnHost: settings.compute?.mcpOnHost === true,
  }
  const reg = registrationFromAgentServer(srv)
  const agent = { compute: opts.compute }
  const before = agentServerPlacement(srv, agent, runtime).runsOn
  const runLocation = srv.transport === 'http' ? undefined : copiedRunLocation(srv, reg, before, others.length > 0, runtime)
  if (runLocation) reg.runLocation = runLocation
  const notes: string[] = []

  if (others.length) {
    const runs = reg.url ? `connects to ${reg.url}` : `runs ${[reg.npmPackage ?? reg.pypiPackage, reg.command, ...(reg.args ?? [])].filter(Boolean).join(' ')}`
    const where = runLocation === 'shared' ? ' in the shared container' : ''
    notes.push(`Other agents also use the name ${srv.name}: ${others.map((f) => f.fileName).join(', ')}. They will use this server instead of their own, with the credentials they have stored for ${srv.name}. It ${runs}${where}.`)
  }

  const after = agentServerPlacement(pinServerConfigToRegistration(srv, reg), agent, runtime).runsOn
  if (srv.transport !== 'http' && after !== before) {
    const why = others.length
      ? 'other agents have a server with this name, and theirs may be set to a container'
      : 'the runtime has not approved this server for the host'
    const signIn = reg.credentialFiles?.length ? ', or ask you to sign in again' : ''
    const undo = before === 'Host' ? ' To run it on the host, open it in Settings → MCP servers and set Location to Host.' : ''
    notes.push(`It runs ${LOCATION_TEXT[before]} now. After this it runs ${LOCATION_TEXT[after]}, because ${why}. It may stop working there${signIn}.${undo}`)
  }

  const headers = literalHeaders(srv)
  const enterIt = `Enter it in Settings → MCP servers → ${srv.name} → Per-agent keys.`
  for (const { header, key } of headers) {
    if (!key || !filePath) notes.push(`The value of its ${header} header is not copied. ${enterIt}`)
  }
  if (notes.length && !(await confirm(notes))) return false

  // Into the agent's own identity, where Settings stores per-agent keys: never into settings.
  const notStored: string[] = []
  for (const { header, key, value } of filePath ? headers : []) {
    if (!key) continue
    const stored = await api.setMcpCredential({ filePath: filePath!, serverName: srv.name, envKey: key, value })
      .catch((err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) }))
    if (!stored.success) notStored.push(`The value of its ${header} header could not be stored in the agent: ${stored.error ?? 'unknown error'} The server is added without it. ${enterIt}`)
  }
  if (notStored.length && !(await confirm(notStored))) return false

  // No host approval: the click grants none, also when one was taken back meanwhile.
  await addRuntimeMcpServer(api, reg, opts.bundledServers, { approveHost: false })
  return true
}

function refuseRegisteredName(current: McpServerRegistration[], name: string): void {
  if (!current.some((s) => s.name === name)) return
  // The list this was picked from was out of date: the next read gets the current one.
  invalidateConfigCaches()
  throw new Error(`a server named "${name}" is already registered in this runtime`)
}

/**
 * Register a server in the runtime from outside Settings → MCP (an agent's
 * Config tab). Same rules as the Settings list: a host registration is
 * approved for its package, a bundled server is stamped with its version,
 * and a managed package downloads in the background. Refused when the
 * runtime already has a server by that name. `approveHost: false`: the
 * owner did not choose the location here, so host approvals stay as they are.
 */
export async function addRuntimeMcpServer(api: AdfApi, reg: McpServerRegistration, bundledServers: BundledServers, { approveHost = true } = {}): Promise<void> {
  const settings = await api.getSettings()
  const current = (settings.mcpServers as McpServerRegistration[] | undefined) ?? []
  refuseRegisteredName(current, reg.name)
  const compute = settings.compute
  const builtIn = builtInManagedServer(reg, bundledServers, compute?.hostAccessEnabled, compute?.mcpOnHost === true)
  const next = [...current, builtIn ? { ...reg, version: builtIn.version } : reg]
  const approval = reconcileHostApprovedRegistrations(current, next, (compute?.hostApproved as string[] | undefined) ?? [], compute?.hostApprovedSources as Record<string, string> | undefined)
  await writeOrThrow(api, { mcpServers: next, ...(approveHost ? { compute: { hostApproved: approval.approved, hostApprovedSources: approval.sources } } : {}) })

  if (!builtIn && reg.managed) {
    void installManagedMcpPackage(api, reg).then(async (version) => {
      if (!version) return
      // Onto the list as it is now; never onto a registration edited since.
      const latest = ((await api.getSettings()).mcpServers as McpServerRegistration[] | undefined) ?? []
      await writeOrThrow(api, {
        mcpServers: latest.map((s) => (s.id === reg.id && sameExecutableIdentity(s, reg) ? { ...s, version } : s)),
      })
    }).catch((err: unknown) => console.warn(`[MCP] The installed version of ${reg.name} was not recorded:`, err))
  }
}
