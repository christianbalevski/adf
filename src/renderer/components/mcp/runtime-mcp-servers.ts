import type { AdfApi } from '../../../preload/api'
import type { McpServerConfig } from '../../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../shared/types/ipc.types'
import { pinServerConfigToRegistration, reconcileHostApprovedRegistrations, registrationSourceIdentity, sameExecutableIdentity } from '../../../shared/utils/mcp-config'
import { agentServerPlacement, type McpLocation, type RuntimeHostApproval } from '../../../shared/utils/mcp-host-placement'
import { shownText } from '../../../shared/utils/review-text'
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
 * would replace that token. `stored`: the keys the agent already holds for the
 * server, declared or not; none of them is overwritten.
 */
export function literalHeaders(srv: McpServerConfig, stored: string[] = []): { header: string; value: string; key?: string }[] {
  if (srv.transport !== 'http') return []
  const taken = new Set([
    ...stored,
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
 * location is left out (planCopy decides it), and so are the fields a
 * server of this transport does not use. A server with credential files or
 * literal headers keeps its credentials per agent: this agent goes on using
 * its own, and no other agent gets them.
 */
export function registrationFromAgentServer(srv: McpServerConfig, stored: string[] = []): McpServerRegistration {
  const isHttp = srv.transport === 'http'
  const headers = literalHeaders(srv, stored)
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

/** One paragraph for the owner. Text from the agent file or a file name is set apart: it must not read as ours. */
export type RuntimeCopyNote = (string | { fileText: string })[]

const LOCATION_TEXT: Record<McpLocation, string> = {
  Host: 'on the host',
  Shared: 'in the shared container',
  Isolated: "in this agent's own container",
}

const MAX_LISTED = 10
/** File texts in a row, each on its own, without a list so long that the rest is off the screen. */
function listed(texts: string[], separator: string): RuntimeCopyNote {
  const note = texts.slice(0, MAX_LISTED).flatMap((fileText, i) => (i ? [separator, { fileText }] : [{ fileText }]))
  return texts.length > MAX_LISTED ? [...note, ` and ${texts.length - MAX_LISTED} more`] : note
}

/** The server and the path on their own: a long path or a user name must not hide the server. */
function urlParts(url: string): RuntimeCopyNote {
  try {
    const { protocol, host, pathname } = new URL(url)
    return [{ fileText: `${protocol}//${host}` }, ', path ', { fileText: pathname }]
  } catch {
    return [{ fileText: url }]
  }
}

/**
 * Whether text of a command or URL looks like it holds a secret: a value for a
 * name like "token", a user name in a URL, a known key prefix, an ID, or a long
 * mix of letters and digits. A ${VARIABLE} is none. For a warning only.
 */
export function looksSecret(text: string): boolean {
  const name = '(?:key|token|secret|passw|pwd|credential|auth|signature)'
  return new RegExp(`${name}[\\w-]*=[^\\s$]|^[\\w-]*${name}[\\w-]*:\\s*[^\\s$]`, 'i').test(text)
    || /:\/\/[^/?#\s]*@/.test(text)
    || /\bbearer\s+[^\s$]/i.test(text)
    || /\b(?:sk|pk|gh[a-z]|github_pat|glpat|xox[a-z])[-_][\w-]{8,}/.test(text)
    || /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.test(text)
    || (text.match(/\w{20,}/g) ?? []).some((word) => /\d/.test(word) && /[a-z]/i.test(word))
}

/** As looksSecret, and the argument after a flag like --token. */
function argsLookSecret(args: string[]): boolean {
  return args.some((arg, i) => looksSecret(arg)
    || (/^--?[\w-]*(?:key|token|secret|passw|pwd|credential|auth)$/i.test(arg) && !!args[i + 1] && !args[i + 1].startsWith('-')))
}

/** Whether what starts is the package itself. Beside a package, a `command` can start something else. */
function startsItsPackage(reg: McpServerRegistration): boolean {
  const pkg = reg.npmPackage ?? reg.pypiPackage
  if (!pkg) return false
  if (!reg.command) return true
  if (reg.command !== (reg.npmPackage ? 'npx' : 'uvx')) return false
  const first = reg.args?.find((arg) => !['-y', '--yes', '-q', '--quiet'].includes(arg))
  return first === pkg || (!!first?.startsWith(`${pkg}@`) && /^[\w.^~-]+$/.test(first.slice(pkg.length + 1)))
}

/** The owner approved exactly this for the host: the package on record, and nothing else starts. */
function approvedForHost(reg: McpServerRegistration, runtime: RuntimeHostApproval): boolean {
  return runtime.hostAccessEnabled && runtime.hostApproved.includes(reg.name)
    && runtime.hostApprovedSources?.[reg.name] === registrationSourceIdentity(reg)
    && startsItsPackage(reg)
}

/** Two spellings of one path. Case counts, except on Windows. */
const pathKey = (path: string): string => (/^[a-z]:|\\/i.test(path) ? path.replace(/\\/g, '/').toLowerCase() : path)

interface CopyOptions {
  compute: { enabled?: boolean; host_access?: boolean } | undefined
  isolatedWorkspace: boolean
  /** The agent's file; null for a template, which has no identity to store a value in. */
  filePath: string | null
}

/**
 * The copy of an agent's server, and what the owner must know first.
 *
 * It applies to every agent with a server by this name, also to one this
 * runtime does not list, and to settings changed later. So it is set to the
 * container, where each isolated agent keeps its own: no server moves to a
 * less private place. 'host' is kept only where it runs now, when the owner
 * approved this package under this name and no other agent has the name.
 */
async function planCopy(api: AdfApi, srv: McpServerConfig, { compute, isolatedWorkspace, filePath }: CopyOptions) {
  const { files } = await api.listMcpCredentialFiles({ serverName: srv.name })
  const isOwn = (path: string): boolean => !!filePath && pathKey(path) === pathKey(filePath)
  const others = files.filter((f) => !isOwn(f.filePath))
  const stored = files.find((f) => isOwn(f.filePath))?.populatedKeys
  // Last: the location depends on it.
  const settings = await api.getSettings()
  refuseRegisteredName((settings.mcpServers as McpServerRegistration[] | undefined) ?? [], srv.name)
  const runtime: RuntimeHostApproval = {
    isolatedWorkspace,
    hostAccessEnabled: settings.compute?.hostAccessEnabled === true,
    hostApproved: settings.compute?.hostApproved ?? [],
    hostApprovedSources: settings.compute?.hostApprovedSources,
    mcpOnHost: settings.compute?.mcpOnHost === true,
  }

  const reg = registrationFromAgentServer(srv, stored)
  const isHttp = srv.transport === 'http'
  const before = agentServerPlacement(srv, { compute }, runtime).runsOn
  if (!isHttp) {
    if (before === 'Host' && !others.length && approvedForHost(reg, runtime)) reg.runLocation = 'host'
    else Object.assign(reg, { runLocation: 'shared', keepsOwnContainer: true } satisfies Partial<McpServerRegistration>)
  }
  const notes: RuntimeCopyNote[] = []

  if (others.length) {
    const command = [reg.npmPackage ?? reg.pypiPackage, reg.command, ...(reg.args ?? [])].filter((part): part is string => !!part)
    notes.push(
      ['Other agents also have a server with this name: ', ...listed(others.map((f) => f.fileName), ', '), '. They will use this server instead of their own, with the credentials they have stored for that name.'],
      isHttp ? ['It connects to ', ...urlParts(reg.url ?? ''), '.'] : ['It runs ', ...listed(command, ' '), '.'],
    )
    if (!isHttp) notes.push(['For those agents it runs in the shared container, or in the agent\'s own container if it has one. Where their server runs on the host now, it leaves the host and may stop working.'])
  }

  const after = agentServerPlacement(pinServerConfigToRegistration(srv, reg, isolatedWorkspace), { compute }, runtime).runsOn
  if (!isHttp && after !== before) {
    const signIn = reg.credentialFiles?.length ? ', or ask you to sign in again' : ''
    const undo = before === 'Host' ? ' To run it on the host for every agent with this name, open it in Settings → MCP servers and set Location to Host.' : ''
    notes.push([`For this agent it runs ${LOCATION_TEXT[before]} now. After this it runs ${LOCATION_TEXT[after]}. It may stop working there${signIn}.${undo}`])
  }

  const plain = ' looks like it holds a password or key. Settings stores it as plain text, and every agent that uses this server gets it.'
  if (isHttp && looksSecret(reg.url ?? '')) notes.push([`Its URL${plain}`])
  if (!isHttp && argsLookSecret([reg.command ?? '', ...(reg.args ?? [])])) notes.push([`Its command${plain}`])

  const headers = literalHeaders(srv, stored)
  for (const { header, key } of headers) {
    if (key && filePath) continue
    notes.push(['The value of its header ', { fileText: header }, ' is not copied. ', ...enterValue(srv, key)])
  }
  return { reg, headers, notes }
}

/** Where a value that was not stored can be entered, for every kind of server. */
function enterValue(srv: McpServerConfig, key: string | undefined): RuntimeCopyNote {
  if (!key) return ['The server uses its token variable ', { fileText: srv.bearer_token_env_var ?? '' }, ' instead.']
  return ['To enter it, open the agent\'s Identity tab, choose Add Key, and use the purpose ', { fileText: `mcp:${srv.name}:${key}` }, '.']
}

/**
 * "Add to runtime": copy an agent's own server into the runtime's settings.
 * From then on every agent with a server by this name connects with the copy.
 * `confirm` is asked first when that changes something for the owner, and
 * again when the answer changed meanwhile; `added: false` means Cancel, with
 * nothing written. `problem`: added, but a value could not be stored.
 */
export async function addAgentServerToRuntime(api: AdfApi, srv: McpServerConfig, opts: CopyOptions & {
  bundledServers: BundledServers
  confirm: (notes: RuntimeCopyNote[]) => Promise<boolean>
}): Promise<{ added: boolean; problem?: string }> {
  const { filePath, confirm } = opts
  let plan = await planCopy(api, srv, opts)
  let accepted = ''
  while (plan.notes.length && JSON.stringify(plan.notes) !== accepted) {
    accepted = JSON.stringify(plan.notes)
    if (!(await confirm(plan.notes))) return { added: false }
    plan = await planCopy(api, srv, opts)
  }

  // No host approval: the click grants none.
  await addRuntimeMcpServer(api, plan.reg, opts.bundledServers, { approveHost: false })

  // After the settings: a failed write leaves no value behind. Into the agent's own identity, never into settings.
  const failed: string[] = []
  for (const { header, key, value } of filePath ? plan.headers : []) {
    if (!key) continue
    const stored = await api.setMcpCredential({ filePath: filePath!, serverName: srv.name, envKey: key, value })
      .catch((err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) }))
    if (!stored.success) failed.push(`The value of its header ${shownText(header)} could not be stored in the agent: ${stored.error ?? 'unknown error'} ${enterValue(srv, key).map((part) => (typeof part === 'string' ? part : shownText(part.fileText))).join('')}`)
  }
  return { added: true, ...(failed.length ? { problem: failed.join(' ') } : {}) }
}

function refuseRegisteredName(current: McpServerRegistration[], name: string): void {
  if (!current.some((s) => s.name === name)) return
  // The list this was picked from was out of date: the next read gets the current one.
  invalidateConfigCaches()
  throw new Error(`a server named "${shownText(name)}" is already registered in this runtime`)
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
