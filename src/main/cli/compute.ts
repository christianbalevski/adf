import { NETWORK_FILE, networkEdit, networkLabel, intersectNetwork, type NetworkRule } from '../../shared/utils/agent-network'
import { randomUUID } from 'node:crypto'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import { COMPUTE_TABS, BUILT_IN_COMPUTE_TARGETS, type ComputeAppSettings, type ComputeInventory, type ComputePolicy, type ExecutionTarget, type ExecutionTargetProbeResult } from '../../shared/types/compute.types'
import { effectiveContainerMemoryMb } from '../../shared/constants/compute-defaults'
import { commandTargets, inheritsWorkspace, POLICY_DEFAULTS, privateWorkspace, routesHost, validatePolicy, withWorkspace } from '../../shared/utils/compute-policy'
import { isExecutionTarget, nextExecutionTargetAlias, resolveExecutionTargetAliases, withRegistrationBases } from '../../shared/utils/compute-targets'
import { approveCommand, approvedExactly, describeHostCommand, digestCovers, hostApprovalDigest, hostApprovalsNotSaved, hostApprovalWrite, type HostApprovalChange } from '../../shared/utils/mcp-host-approval'
import { allowHostPatch } from '../../shared/utils/mcp-host-placement'
import { environmentRows, environmentSearch, matchesInventory } from '../../shared/utils/compute-inventory'

const INVENTORY_STATES = ['all', 'running', 'stopped', 'failed', 'absent', 'unknown']

export const COMPUTE_HELP = [
  'adf compute [list|agents] [search] [--state ' + INVENTORY_STATES.join('|') + ']',
  'adf compute show NAME [' + COMPUTE_TABS.join('|') + ']',
  'adf compute start|stop|restart NAME... [--yes]  (confirm stop, restart and bulk actions)',
  'adf compute rebuild|remove NAME --yes  (erases workspace and browser data)',
  'adf compute setup [check|install|machine_init|machine_start] [--yes]',
  'adf compute settings [key=value ...] [--yes]',
  '  workspace=shared|private backend=podman|vm vmMonitor=firecracker|jailer|qemu',
  '  vmImage=ID vmNetwork=none|public vmAgents=ID,... containerAgents=ID,...',
  '  maxStarts=2 maxRunning=0 idleMinutes=15 warm=0 (restart runtime after policy changes)',
  '  machineCpus machineMemoryMb containerMemoryMb containerImage containerPackages hostAccessEnabled mcpOnHost revoke=SERVER,...',
  'adf compute network [--template] ID [offline|allowlist DOMAIN,...|inherit] [--yes]',
  '  Exact public HTTPS domains. Restricted agents use private compute only. Changes require --yes.',
  '  Templates apply to new agents. Restart the runtime for individual agent edits.',
  'adf compute approve AGENT_ID SERVER [DIGEST --yes]  (show what an agent’s MCP server runs, then approve exactly that for the host, and reconnect it)',
  'adf compute targets | test ALIAS | forget ALIAS --yes',
  'adf compute add NAME docker|podman CONTAINER /cwd [CONTEXT] [--follow-name]',
  'adf compute add NAME ssh PROFILE /cwd local-server|remote-server|local-vm|remote-vm',
  'adf compute agent ID [workspace=inherit|shared|private] [access=locked|self-managed]',
  '  [targets=isolated,shared,ALIAS] [default=ALIAS] [host=on|off] [desktop=on|off] [pip=a,b] [--yes]',
  'Host grants and public VM networking require --yes. External endpoints use the runtime owner’s credentials.',
].join('\n')

type Request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) => Promise<unknown>
const csv = (s: string) => s.split(',').map(t => t.trim()).filter(Boolean)
function toggle(value: string) {
  if (['on', 'true'].includes(value)) return true
  if (['off', 'false'].includes(value)) return false
  throw new Error('Use on or off.')
}
function fields(args: string[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const arg of args) {
    const i = arg.indexOf('=')
    if (i < 1) throw new Error('Expected key=value. See adf compute help.')
    const key = arg.slice(0, i)
    if (Object.hasOwn(result, key)) throw new Error('Set ' + key + ' only once.')
    result[key] = arg.slice(i + 1)
  }
  return result
}
/** Number('') is 0, which means unlimited or never for some settings. */
function whole(key: string, value: string): number {
  if (!/^\d+$/.test(value.trim())) throw new Error(key + ' must be a whole number.')
  return Number(value)
}
/** Take --state VALUE or --state=VALUE out of the search words. */
function inventoryFilter(args: string[]): { query: string; state: string } {
  const words: string[] = []
  let state = 'all'
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--state' || arg.startsWith('--state=')) {
      state = arg === '--state' ? args[++i] : arg.slice('--state='.length)
      if (!INVENTORY_STATES.includes(state)) throw new Error('--state must be one of ' + INVENTORY_STATES.join(', ') + '.')
    } else if (arg.startsWith('--')) throw new Error('Unknown option ' + arg + '. See adf compute help.')
    else words.push(arg)
  }
  return { query: words.join(' '), state }
}

/** Both terminal surfaces use the current runtime connection and its owner APIs. */
export async function runCompute(argv: string[], request: Request): Promise<unknown> {
  const yes = argv.includes('--yes')
  const [op = 'list', ...args] = argv.filter(a => a !== '--yes')
  const [name, ...rest] = args
  const confirm = () => { if (!yes) throw new Error('Review the selected runtime and targets, then repeat with --yes to confirm.') }
  async function call<T>(method: Parameters<Request>[0], path: string, body?: unknown): Promise<T> {
    const result = await request(method, path, body) as T & { success?: boolean; error?: string }
    if (result?.success === false) throw new Error(result.error || 'Compute operation failed on ' + path)
    return result
  }
  if (['help', '--help', '-h'].includes(op)) return COMPUTE_HELP
  if (op === 'setup') {
    if (name && name !== 'check') confirm()
    return call('POST', '/compute/setup', { step: name || 'check' })
  }
  const inventory = () => call<ComputeInventory>('GET', '/compute/containers?inventory=1')
  if (['start', 'stop', 'restart', 'remove', 'rebuild'].includes(op) && name) {
    if (op !== 'start' || rest.length) confirm()
    if (rest.length && !['start', 'stop'].includes(op)) throw new Error('Select one environment for ' + op)
    const { containers } = await inventory()
    for (const key of args) {
      const row = containers.find(c => c.name === key)
      if (!row && key === 'adf-mcp' && op === 'start') continue
      if (!row || (!row.managed && !['remove', 'rebuild'].includes(op))) throw new Error('Select a managed environment from adf compute list.')
    }
    const results = []
    for (const key of new Set(args)) {
      const row = containers.find(c => c.name === key)
      if (!row && key === 'adf-mcp' && op === 'start') { results.push(await call('POST', '/compute/start')); continue }
      if (!row) continue
      const path = '/compute/containers/' + encodeURIComponent(key) + '/'
      if (op === 'remove' && (row.running || key === 'adf-mcp')) throw new Error('Remove only stopped, non-shared environments.')
      if (op === 'rebuild' && key === 'adf-mcp') {
        await call('POST', '/compute/destroy')
        results.push(await call('POST', '/compute/start'))
      } else {
        if (op === 'restart' && row.running) await call('POST', path + 'stop')
        results.push({ name: key, result: await call('POST', path + (op === 'remove' ? 'destroy' : op === 'restart' ? 'start' : op)) })
      }
    }
    return results
  }
  const settings = async () => (await call<{ value: ComputeAppSettings }>('GET', '/settings/compute')).value
  // The runtime merges a partial policy into the stored one, so send only what was named.
  type Patch = Partial<Omit<ComputeAppSettings, 'policy'>> & { policy?: Partial<ComputePolicy>; hostApprovals?: Record<string, HostApprovalChange> }
  const save = async (value: Patch) => {
    const saved = await call<{ value?: unknown }>('PUT', '/settings/compute', { value })
    const problem = hostApprovalsNotSaved(value, saved?.value)
    if (problem) throw new Error(problem)
  }
  if (op === 'network') {
    const template = name === '--template'
    const [id, mode, domains, ...extra] = template ? rest : args
    if (!id || id.startsWith('--') || extra.length) throw new Error('Choose an agent or template ID. See adf compute help.')
    const edit = mode ? networkEdit(mode, domains) : undefined
    if (edit) confirm()
    if (template) {
      const path = '/templates/' + encodeURIComponent(id)
      if (edit?.mode === 'inherit') await call('DELETE', path + '/files?path=' + encodeURIComponent(NETWORK_FILE))
      else if (edit) await call('PUT', path + '/files', { path: NETWORK_FILE, content: JSON.stringify(edit) })
      const result = await call<{ contents: { network?: NetworkRule } }>('GET', path)
      return { template: id, network: result.contents.network ?? 'inherit', appliesTo: 'New agents' }
    }
    const agent = (await inventory()).agents?.find(a => a.id === id)
    if (!agent) throw new Error('Choose an agent ID from adf compute agents.')
    if (edit) await save({ networkEdit: { agentId: id, rule: edit } })
    const saved = edit ? (edit.mode === 'inherit' ? undefined : edit) : agent.savedNetwork
    const next = intersectNetwork(agent.templateNetwork, saved)
    return { id, inherited: agent.templateNetwork, saved: saved ?? 'inherit', active: agent.activeNetwork ?? 'default',
      afterRestart: next ?? 'default', restartRequired: JSON.stringify(next) !== JSON.stringify(agent.activeNetwork) }
  }
  const current = await settings()
  const targets = current.executionTargets ?? []
  const aliases = resolveExecutionTargetAliases(targets)
  const find = (key: string) => aliases.find(t => t.alias === key || t.target.id === key)?.target
  if (op === 'settings') {
    const policy = { ...POLICY_DEFAULTS, ...current.policy }
    if (!name) return { ...current, policy, active: (await inventory()).policy }
    const patch: Patch = {}
    for (const [key, value] of Object.entries(fields(args))) {
      if (Object.hasOwn(policy, key)) {
        const original = policy[key as keyof typeof policy]
        const change = { [key]: Array.isArray(original) ? csv(value) : typeof original === 'number' ? whole(key, value) : value }
        if (key === 'vmNetwork' && value === 'public') confirm()
        Object.assign(policy, change)
        patch.policy = { ...patch.policy, ...change }
      } else if (key === 'hostAccessEnabled' || key === 'mcpOnHost') {
        if (toggle(value)) confirm()
        patch[key] = toggle(value)
        if (key === 'mcpOnHost' && patch[key]) patch.hostAccessEnabled = true
      } else if (key === 'revoke') {
        const names = csv(value)
        const approved = current.hostApproved ?? []
        const missing = names.filter(v => !approved.includes(v))
        if (!names.length || missing.length) {
          throw new Error('Not approved for the host: ' + (missing.join(', ') || '(no name given)') + '. Approved: ' + (approved.join(', ') || 'none') + '.')
        }
        patch.hostApprovals = Object.fromEntries(names.map(v => [v, null]))
      } else if (key === 'containerPackages') patch.containerPackages = csv(value)
      else if (key === 'containerImage' && value.trim()) patch.containerImage = value.trim()
      else if (key === 'containerMemoryMb' && effectiveContainerMemoryMb(value) !== null) patch.containerMemoryMb = Number(value)
      else if (key === 'machineMemoryMb' || key === 'machineCpus') {
        const n = whole(key, value)
        if (key === 'machineCpus' ? n < 1 || n > 16 : n < 512 || n > 32768) throw new Error('Invalid ' + key)
        patch[key] = n
      } else throw new Error('Unknown or invalid setting ' + key)
    }
    const error = validatePolicy(policy)
    if (error) throw new Error(error)
    await save(patch)
    return { saved: patch, restartRequired: !!patch.policy, ...(patch.hostApprovals ? { stopped: 'MCP servers that ran on the host by these approvals are stopped.' } : {}) }
  }
  if (op === 'approve' && name && rest[0]) {
    const [serverName, digest] = rest
    const { value: registrations } = await call<{ value: Array<{ name: string }> | null }>('GET', '/settings/mcpServers')
    if (registrations?.some(r => r.name === serverName)) throw new Error(serverName + ' is set up in Settings. Choose where it runs there.')
    const { config } = await call<{ config: AgentConfig }>('GET', '/agents/' + encodeURIComponent(name) + '/config')
    const server = config.mcp?.servers?.find(s => s.name === serverName)
    if (!server || server.transport !== 'stdio') throw new Error('This agent has no local MCP server named ' + serverName + '.')
    const approvals = { ...current, hostAccessEnabled: current.hostAccessEnabled === true, hostApproved: current.hostApproved ?? [] }
    const shown = { server: serverName, runs: describeHostCommand(server) }
    if (!digest) {
      const now = hostApprovalDigest(server)
      return { ...shown, digest: now, approved: approvedExactly(serverName, server, approvals, config.id),
        approve: [approveCommand(name, serverName), now, '--yes'].join(' ') }
    }
    if (!digestCovers(digest, server)) throw new Error('The server is not the one with this digest. It may have changed: run adf compute approve ' + name + ' ' + serverName + ' and review it again.')
    confirm()
    // Approves the server only; the Host access switch stays as it is.
    const { hostAccessEnabled: _, ...patch } = hostApprovalWrite(approvals, allowHostPatch(serverName, { agentId: config.id, entry: server }, true, approvals, digest))
    await save(patch)
    const hostAccessEnabled = current.hostAccessEnabled === true
    // The approval applies at the server's next start, so it is started again now.
    const restart = !hostAccessEnabled ? 'Not restarted: Host access is off. Turn it on (adf compute settings hostAccessEnabled=on --yes), then approve again or restart the server.'
      : await call<{ location?: string; error?: string }>('POST', '/agents/' + encodeURIComponent(name) + '/mcp/servers/' + encodeURIComponent(serverName) + '/restart')
        .then(r => r.error ? 'Restarted, but it did not connect: ' + r.error : 'Restarted. It runs in: ' + (r.location ?? 'unknown') + '.',
          (err: unknown) => 'Not restarted: ' + (err instanceof Error ? err.message : String(err)) + ' The approval applies when the server starts next.')
    return { ...shown, digest, approved: true, hostAccessEnabled, restart }
  }
  if (op === 'targets') return aliases
  if (op === 'add' && name) {
    const [engine, ref, workdir, profile, extra] = rest.filter(v => v !== '--follow-name')
    const candidate = { id: 'target-' + randomUUID(), name, engine, workdir, ...(engine === 'ssh'
      ? { connection: ref, kind: profile }
      : { containerRef: ref, kind: profile ? 'remote-container' : 'local-container', ...(profile && { connection: profile }) }) }
    if (extra || !isExecutionTarget(candidate)) throw new Error(COMPUTE_HELP)
    const target: ExecutionTarget = { ...candidate, alias: nextExecutionTargetAlias(name, candidate.engine, targets) }
    const probe = await call<ExecutionTargetProbeResult>('POST', '/compute/execution-targets/test', target)
    if (target.engine !== 'ssh' && !rest.includes('--follow-name')) {
      if (!probe.containerId) throw new Error('The runtime did not return a container ID.')
      target.expectedContainerId = probe.containerId
    }
    // The probe can take a while. Another client may have added or removed targets since.
    const latest = (await settings()).executionTargets ?? []
    target.alias = nextExecutionTargetAlias(name, target.engine, latest)
    await save({ executionTargets: [...latest, target] })
    return target
  }
  if (op === 'test' || op === 'forget') {
    const target = find(name)
    if (!target) throw new Error('Choose an alias from adf compute targets.')
    if (op === 'test') return call('POST', '/compute/execution-targets/test', target)
    confirm()
    await save({ executionTargets: targets.filter(t => t.id !== target.id) })
    return { removed: target.id }
  }
  const listing = op === 'list' || op === 'agents' ? inventoryFilter(args) : undefined
  const fleet = await inventory()
  const rows = environmentRows(fleet, targets)
  if (listing) {
    const matches = (text: string, status: string) => matchesInventory(text, status, listing.query, listing.state)
    if (op === 'list') return rows.filter(r => matches(environmentSearch(r), r.state))
    return (fleet.agents ?? []).map(a => ({ ...a, state: rows.find(r => r.name === a.workspace)?.state ?? 'absent' }))
      .filter(a => matches([a.name, a.id, a.workspace, networkLabel(a.activeNetwork), ...a.targets].join(' '), a.state))
  }
  if (op === 'show' && name) {
    const row = rows.find(r => r.name === name || r.id === name)
    if (!row) throw new Error('Choose a name from adf compute list.')
    const tab = rest[0] ?? 'summary'
    if (!COMPUTE_TABS.some(t => t === tab)) throw new Error(COMPUTE_HELP)
    if (tab === 'activity') return call('GET', '/compute/exec-log?name=' + encodeURIComponent(row.external?.id ?? row.name))
    if (row.external) {
      if (tab === 'summary' || tab === 'inspect') return row
      throw new Error('External endpoints support summary, activity, inspect and test. Use the owner’s tools for system diagnostics.')
    }
    const detail = await call<Record<string, unknown>>('GET', '/compute/containers/' + encodeURIComponent(row.name) + '?tab=' + tab)
    return tab === 'summary' ? { ...row, overview: detail.overview } : detail[tab]
  }
  if (op === 'agent' && name) {
    const agent = fleet.agents?.find(a => a.id === name)
    if (!agent?.closed) return editAgent()
    const { sessionId } = await call<{ sessionId: string }>('POST', '/client/sessions', { client: 'adf compute', version: '1' })
    const session = '/client/sessions/' + encodeURIComponent(sessionId)
    try {
      const held = await call<{ agentId: string; needsPassword?: boolean }>('POST', session + '/documents', { filePath: agent.filePath })
      if (held.agentId !== name || held.needsPassword) throw new Error('Open and unlock this agent in Studio first.')
      return await editAgent()
    } finally {
      await call('DELETE', session)
    }
  }
  throw new Error(COMPUTE_HELP)

  async function editAgent() {
    const url = '/agents/' + encodeURIComponent(name) + '/config'
    const { config, revision } = await call<{ config: AgentConfig; revision: number }>('GET', url)
    if (rest.length && !Number.isInteger(revision)) throw new Error('Update the daemon before editing agent settings safely.')
    const changes = fields(rest)
    for (const k of Object.keys(changes)) {
      if (!['workspace', 'access', 'targets', 'default', 'host', 'desktop', 'pip'].includes(k)) throw new Error('Unknown agent setting ' + k)
    }
    const original = config.compute
    let c: NonNullable<AgentConfig['compute']> = { ...(original ?? { enabled: false }) }
    if (changes.access !== undefined) {
      if (!['locked', 'self-managed'].includes(changes.access)) throw new Error(COMPUTE_HELP)
      config.locked_fields = (config.locked_fields ?? []).filter(k => k !== 'compute')
      if (changes.access === 'locked') config.locked_fields.push('compute')
    }
    if (changes.workspace !== undefined) {
      const w = changes.workspace
      if (w !== 'shared' && w !== 'private' && w !== 'inherit') throw new Error(COMPUTE_HELP)
      c = withWorkspace(c, w)
    }
    const resolve = (key: string) => {
      if (BUILT_IN_COMPUTE_TARGETS.some(t => t === key)) return key
      const target = find(key) ?? rows.find(r => r.external && (r.id === key || r.name === key))?.external
      if (!target) throw new Error('Unknown target ' + key)
      return target.id
    }
    if (changes.host !== undefined && changes.targets === undefined && changes.default === undefined && inheritsWorkspace(c)) {
      c.host_access = toggle(changes.host)
    } else if (changes.targets !== undefined || changes.default !== undefined || changes.host !== undefined) {
      const policy = fleet.policy ?? POLICY_DEFAULTS
      const previous = commandTargets(c, policy)
      let ids = changes.targets === undefined ? previous : withRegistrationBases(csv(changes.targets).map(resolve))
      if (changes.host !== undefined) ids = toggle(changes.host) ? [...ids, 'host'] : ids.filter(t => t !== 'host')
      ids = [...new Set(ids)]
      const hostChanged = changes.host !== undefined || previous.includes('host') !== ids.includes('host')
      const hostAccess = hostChanged ? ids.includes('host') : c.host_access
      if (!ids.length || ids.length > 20) throw new Error('Choose 1–20 targets.')
      const preferred = changes.default === undefined ? c.default_target ?? c.target : resolve(changes.default)
      if (changes.default !== undefined && !ids.includes(preferred!)) throw new Error('Default must be assigned.')
      const enabled = changes.targets === undefined ? privateWorkspace(c, policy) : ids.includes('isolated')
      c = { ...c, enabled, host_access: hostAccess, allowed_targets: ids,
        default_target: preferred && ids.includes(preferred) ? preferred : ids[0] }
      delete c.target
    }
    if (changes.desktop !== undefined) c.browser = toggle(changes.desktop)
    if (changes.pip !== undefined) {
      const pip = csv(changes.pip)
      if (pip.length > 100) throw new Error('Choose up to 100 Python packages.')
      c.packages = { ...c.packages, pip }
    }
    if ((c.allowed_targets?.length ?? 0) > 20) throw new Error('Choose up to 20 targets.')
    // One check for every edit above: a new grant, or an MCP-only grant that now reaches commands.
    if ((c.host_access && !original?.host_access) || (routesHost(c) && !routesHost(original))) confirm()
    if (rest.length) await call('PUT', url + '?baseRevision=' + revision, { ...config, compute: c })
    return { id: config.id, compute: c, access: config.locked_fields?.includes('compute') ? 'locked' : 'self-managed' }
  }
}

export function formatCompute(result: unknown): string {
  if (typeof result === 'string') return result
  if (Array.isArray(result) && result.length && result.every(row => row?.state)) {
    // Agents are addressed by ID, environments by name.
    return result.map(row => [row.name, ...(row.kind ? [] : [row.id]), row.state, row.kind ?? row.workspace, ...(row.network ? [row.network.label] : []),
      ...(row.activeNetwork ? [networkLabel(row.activeNetwork)] : []),
      row.assigned?.map((a: { name: string }) => a.name).join(', ') ?? row.targets.join(', ')].join('  ')).join('\n')
  }
  return JSON.stringify(result, null, 2)
}
