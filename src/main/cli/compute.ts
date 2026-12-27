import { NETWORK_FILE, NETWORK_LIMIT_NOTE, describeNetwork, effectiveNetwork, networkGain, networkLabel, networkSites, summarizeNetwork, type NetworkEdit, type NetworkRule } from '../../shared/utils/agent-network'
import { randomUUID } from 'node:crypto'
import type { AgentConfig, ComputeConfig, ToolDeclaration } from '../../shared/types/adf-v02.types'
import { COMPUTE_TABS, BUILT_IN_COMPUTE_TARGETS, type BrowserSessionInfo, type ComputeAgent, type ComputeAppSettings, type ComputeInventory, type ComputePolicy, type ComputeSetupResult, type ExecutionTarget, type ExecutionTargetProbeResult } from '../../shared/types/compute.types'
import { effectiveContainerMemoryMb } from '../../shared/constants/compute-defaults'
import { commandTargets, inheritsWorkspace, POLICY_DEFAULTS, privateWorkspace, routesHost, validatePolicy, withWorkspace } from '../../shared/utils/compute-policy'
import { assignedTargets, configuredTargetIds, isExecutionTarget, nextExecutionTargetAlias, registeredEndpoint, registeredName, resolveExecutionTargetAliases, targetRegistration, withRegistrationBases } from '../../shared/utils/compute-targets'
import { approveCommand, approvedExactly, describeHostCommand, digestCovers, hostApprovalDigest, hostApprovalsNotSaved, hostApprovalWrite, type HostApprovalChange } from '../../shared/utils/mcp-host-approval'
import { allowHostPatch } from '../../shared/utils/mcp-host-placement'
import { environmentRows, environmentSearch, matchesInventory } from '../../shared/utils/compute-inventory'
import { dedupeToolDeclarations } from '../../shared/utils/tool-declarations'
import { UNSAFE_DISPLAY_CHARS } from '../daemon/remote-access/config'
import { printable } from '../services/peer-text'
import { defaultChanges, describeDefaultChanges, hostRefusal, movesToHost, networkChange, settingsChanges, standingDefault, uncheckedAgents, type ComputeWorld, type DefaultChange } from '../../shared/utils/compute-defaults'
import { parseTransfer } from './compute-paths'

const INVENTORY_STATES = ['all', 'running', 'stopped', 'failed', 'absent', 'unknown']
const SETUP_STEPS = ['check', 'install', 'machine_init', 'machine_start']
const AGENT_TOOLS = ['compute_exec', 'fs_transfer']
/** What an agent's compute_exec or fs_transfer declaration allows. `off` keeps
 *  the approval flag, which lets authorized code call a disabled tool
 *  (adf-call-handler.ts); `blocked` clears it. */
const TOOL_STATES = {
  blocked: 'off for the agent and for authorized code',
  off: 'off for the agent; authorized code can still use it',
  approval: 'asks you before each call the model makes; authorized code can use it without asking',
  on: 'on without asking',
}
/** Longer than a copy's own limits: 2 minutes each way, after an isolated container is set up. */
const TRANSFER_TIMEOUT_MS = 30 * 60_000

/** First words of /compute, for the terminal app's completion and usage line. */
export const COMPUTE_COMMANDS = ['help', 'list', 'agents', 'status', 'show', 'cp', 'agent', 'workdir', 'tools', 'desktop', 'settings', 'network', 'approve', 'targets', 'add', 'edit', 'test', 'forget', 'setup', 'start', 'stop', 'restart', 'rebuild', 'remove']

export const COMPUTE_HELP = [
  'adf compute [list|agents] [search] [--state ' + INVENTORY_STATES.join('|') + ']',
  'adf compute status  (the runtime’s container service)',
  'adf compute show NAME [' + COMPUTE_TABS.join('|') + ']',
  'adf compute cp AGENT ENVIRONMENT:PATH ENVIRONMENT:PATH',
  '  ENVIRONMENT is vfs, isolated, shared, host or a target from adf compute targets.',
  '  PATH is relative to it. End the second with / to copy into a folder, or leave it empty to keep the path.',
  '  The agent must be allowed to use both. host is its folder on the runtime’s computer.',
  'adf compute start|stop|restart NAME... [--yes]  (confirm stop, restart and bulk actions)',
  'adf compute rebuild|remove NAME --yes  (erases workspace and browser data)',
  'adf compute setup [' + SETUP_STEPS.join('|') + '] [--yes]  (install shows its command first)',
  'adf compute settings [key=value ...] [--yes]',
  '  workspace=shared|private backend=podman|vm vmMonitor=firecracker|jailer|qemu',
  '  vmImage=ID vmNetwork=none|public vmAgents=ID,... containerAgents=ID,...',
  '  maxStarts=2 maxRunning=0 idleMinutes=15 warm=0 (restart runtime after policy changes)',
  '  machineCpus machineMemoryMb containerMemoryMb containerImage containerPackages hostAccessEnabled mcpOnHost revoke=SERVER,...',
  'adf compute network AGENT [unlimited|allowlist SITE,...|offline|inherit] [--yes]  (the agent’s network limit)',
  'adf compute network --template ID [unlimited|allowlist SITE,...|offline] [--yes]  (the limit its new agents start with)',
  '  unlimited: No limit. allowlist: Allowed sites, HTTPS and WSS on port 443. example.org is one site, *.example.org its subdomains.',
  '  offline: Offline. inherit: From the agent file, the limit that the file carries.',
  '  With a limit, commands run in the agent’s private workspace only. Restart the runtime to apply a change.',
  '  ' + NETWORK_LIMIT_NOTE,
  '  If lifting a limit makes the host the default again, add --restore-host.',
  'adf compute approve AGENT_ID SERVER [DIGEST --yes]  (show what an agent’s MCP server runs, then approve exactly that for the host, and reconnect it)',
  'adf compute targets | test ALIAS | forget ALIAS --yes',
  'adf compute add NAME docker|podman CONTAINER /cwd [CONTEXT] [--follow-name]',
  'adf compute add NAME ssh PROFILE /cwd local-server|remote-server|local-vm|remote-vm',
  'adf compute edit ALIAS [name=NAME] [cwd=/path] [--yes]  (the alias and agent assignments stay)',
  'adf compute agent ID [workspace=inherit|shared|private] [access=locked|self-managed]',
  '  [targets=isolated,shared,ALIAS] [default=ALIAS] [host=on|off] [desktop=on|off] [pip=a,b] [--yes]',
  'adf compute workdir AGENT [add ALIAS NAME /path | remove NAME] [default=ALIAS] [--yes]',
  '  Gives the agent another working directory on a target. It is then called ALIAS--NAME.',
  'adf compute tools AGENT [compute_exec=STATE] [fs_transfer=STATE] [--yes]',
  ...Object.entries(TOOL_STATES).map(([state, effect]) => '  ' + state + ': ' + effect),
  'adf compute desktop AGENT  (address of its desktop, for a browser on the runtime’s computer)',
  'AGENT is an ID or name. Quote key=value when the value has spaces: "name=Build box".',
  'Any command that changes where an agent’s commands run by default names the agent, the old and the new target,',
  '  and needs --yes or default=ALIAS. The host is never chosen unless you name it.',
  'Host grants, tool grants and public VM networking require --yes. External endpoints use the runtime owner’s credentials.',
].join('\n')

/** `timeoutMs` is set for a request that can take longer than the caller's usual limit. */
type Request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, timeoutMs?: number) => Promise<unknown>
/** A stored name on one line, without anything a terminal acts on. */
const shown = (text: string) => printable(text.replace(/\s+/g, ' ')).trim()
const list = (names: string[]) => names.map(shown).join(', ')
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
/** An agent file can hold any value as allowed_targets: say so when it is not what the setting takes. */
function targetsNote(compute: ComputeConfig | undefined): { note?: string } {
  const listed: unknown = compute?.allowed_targets ?? []
  if (Array.isArray(listed) && listed.every(id => typeof id === 'string')) return {}
  return { note: 'allowed_targets in the agent file is not a list of target IDs. What is not a target ID in it is not usable. Set it with adf compute agent ID targets=ALIAS,... or workspace=inherit|shared|private.' }
}
/** The change that adf compute network was given. The runtime checks the sites. */
function networkEdit([word, sites, ...extra]: string[]): NetworkEdit {
  const mode = word.toLowerCase()
  if (mode === 'allowlist') {
    if (extra.length) throw new Error('Separate the sites with commas: allowlist ' + [sites, ...extra].map(s => s.replace(/,$/, '')).join(','))
    if (!sites) throw new Error('Name the allowed sites: allowlist example.org,*.example.org')
    return { mode, domains: networkSites(sites) }
  }
  if (mode !== 'unlimited' && mode !== 'offline' && mode !== 'inherit') throw new Error('Unknown limit ' + word + '. Use unlimited, allowlist, offline or inherit.')
  if (sites) throw new Error('Only allowlist takes sites.')
  return { mode }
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
  try {
    return await dispatch(argv, request)
  } catch (err) {
    // The daemon's reasons quote file, agent and target names too.
    if (err instanceof Error) err.message = printable(err.message)
    throw err
  }
}

async function dispatch(argv: string[], request: Request): Promise<unknown> {
  const yes = argv.includes('--yes')
  const [op = 'list', ...args] = argv.filter(a => a !== '--yes')
  const [name, ...rest] = args
  const confirm = (what = 'Review the selected runtime and targets.') => { if (!yes) throw new Error(what + '\nRepeat with --yes to confirm.') }
  /** What the next write has to confirm. `save` and an agent's `write` ask for all of it at once. */
  const asks: string[] = []
  const ask = (what = 'Review the selected runtime and targets.') => { asks.push(what) }
  /** Both writers come through here, so no command moves an agent's default target unseen. */
  function approve(changes: DefaultChange[], opts: { chosen?: string; host?: boolean; hint: string }) {
    const refused = !opts.host && hostRefusal(changes, opts.chosen, shown)
    if (refused) throw new Error(refused + ' The host is never chosen unless you name it. ' + opts.hint)
    const open = changes.filter(c => !opts.chosen || c.to?.id !== opts.chosen)
    if (open.length) ask(describeDefaultChanges(open, shown) + '\n' + opts.hint)
    if (asks.length) confirm(asks.join('\n'))
  }
  async function call<T>(method: Parameters<Request>[0], path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const result = await request(method, path, body, timeoutMs) as T & { success?: boolean; error?: string }
    if (result?.success === false) throw new Error(result.error || 'Compute operation failed on ' + path)
    return result
  }
  if (['help', '--help', '-h'].includes(op)) return COMPUTE_HELP
  if (op === 'setup') return setup(name || 'check')
  if (op === 'status') {
    if (name) throw new Error('adf compute status takes no name. Use adf compute show NAME.')
    return call('GET', '/compute/status')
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
  async function save(value: Patch, opts: { base?: ComputeAppSettings; found?: ComputeInventory; host?: boolean; hint?: string } = {}) {
    let changes: DefaultChange[] = []
    if (value.networkEdit || value.executionTargets || value.policy || value.hostAccessEnabled !== undefined) {
      const result = settingsChanges(opts.base ?? current, value, opts.found ?? await inventory())
      if (result.unchecked) ask(result.unchecked)
      changes = result.changes
      if (value.networkEdit && !opts.host && changes.some(movesToHost)) {
        throw new Error(describeDefaultChanges(changes, shown) + '\nTo restore the host default after restart, repeat with --restore-host --yes.')
      }
    }
    approve(changes, { host: opts.host, hint: opts.hint ?? 'To keep an agent where it is, set its own target with adf compute agent AGENT default=ALIAS.' })
    const saved = await call<{ value?: unknown }>('PUT', '/settings/compute', { value })
    const problem = hostApprovalsNotSaved(value, saved?.value)
    if (problem) throw new Error(problem)
  }
  if (op === 'network') return network()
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
        if (key === 'vmNetwork' && value === 'public') ask()
        Object.assign(policy, change)
        patch.policy = { ...patch.policy, ...change }
      } else if (key === 'hostAccessEnabled' || key === 'mcpOnHost') {
        if (toggle(value)) ask()
        patch[key] = toggle(value)
        if (key === 'mcpOnHost' && patch[key]) patch.hostAccessEnabled = true
      } else if (key === 'revoke') {
        const names = csv(value)
        const approved = current.hostApproved ?? []
        const missing = names.filter(v => !approved.includes(v))
        if (!names.length || missing.length) {
          throw new Error('Not approved for the host: ' + (missing.join(', ') || '(no name given)') + '. Approved: ' + (list(approved) || 'none') + '.')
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
    await save(patch, { host: patch.hostAccessEnabled })
    return { saved: patch, restartRequired: !!patch.policy, ...(patch.hostApprovals ? { stopped: 'MCP servers that ran on the host by these approvals are stopped.' } : {}) }
  }
  if (op === 'approve' && name && rest[0]) {
    const [serverName, digest] = rest
    const { value: registrations } = await call<{ value: Array<{ name: string }> | null }>('GET', '/settings/mcpServers')
    if (registrations?.some(r => r.name === serverName)) throw new Error(serverName + ' is set up in Settings. Choose where it runs there.')
    const { config } = await call<{ config: AgentConfig }>('GET', '/agents/' + encodeURIComponent(name) + '/config')
    const server = config.mcp?.servers?.find(s => s.name === serverName)
    if (!server || server.transport !== 'stdio') throw new Error('This agent has no local MCP server named ' + serverName + '.')
    const limit = (await inventory()).agents?.find(a => a.id === config.id)?.activeNetwork
    if (limit) throw new Error(shown(config.name) + ' has a network limit (' + networkLabel(limit) + '), so its MCP servers never run on the host. There is nothing to approve.')
    const approvals = { ...current, hostAccessEnabled: current.hostAccessEnabled === true, hostApproved: current.hostApproved ?? [] }
    const program = { server: serverName, runs: describeHostCommand(server) }
    if (!digest) {
      const now = hostApprovalDigest(server)
      return { ...program, digest: now, approved: approvedExactly(serverName, server, approvals, config.id),
        approve: [approveCommand(name, serverName), now, '--yes'].join(' ') }
    }
    if (!digestCovers(digest, server)) throw new Error('The server is not the one with this digest. It may have changed: run adf compute approve ' + name + ' ' + serverName + ' and review it again.')
    ask('This lets the MCP server ' + shown(serverName) + ' of ' + shown(config.name) + ' run on the host:\n' + program.runs.map(l => '  ' + l).join('\n'))
    // Approves the server only; the Host access switch stays as it is.
    const { hostAccessEnabled: _, ...patch } = hostApprovalWrite(approvals, allowHostPatch(serverName, { agentId: config.id, entry: server }, true, approvals, digest))
    await save(patch)
    const hostAccessEnabled = current.hostAccessEnabled === true
    // The approval applies at the server's next start, so it is started again now.
    const restart = !hostAccessEnabled ? 'Not restarted: Host access is off. Turn it on (adf compute settings hostAccessEnabled=on --yes), then approve again or restart the server.'
      : await call<{ location?: string; error?: string }>('POST', '/agents/' + encodeURIComponent(name) + '/mcp/servers/' + encodeURIComponent(serverName) + '/restart')
        .then(r => r.error ? 'Restarted, but it did not connect: ' + r.error : 'Restarted. It runs in: ' + (r.location ?? 'unknown') + '.',
          (err: unknown) => 'Not restarted: ' + (err instanceof Error ? err.message : String(err)) + ' The approval applies when the server starts next.')
    return { ...program, digest, approved: true, hostAccessEnabled, restart }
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
    const now = await settings()
    const latest = now.executionTargets ?? []
    target.alias = nextExecutionTargetAlias(name, target.engine, latest)
    await save({ executionTargets: [...latest, target] }, { base: now })
    return target
  }
  if (op === 'test' || op === 'forget') {
    const target = find(name)
    if (!target) throw new Error('Choose an alias from adf compute targets.')
    if (op === 'test') return call('POST', '/compute/execution-targets/test', target)
    ask('This removes ' + shown(target.name) + ' (' + aliases.find(t => t.target.id === target.id)!.alias + ').\n' + usersOf(target, await inventory()))
    await replaceTarget(target)
    return { removed: target.id }
  }
  if (op === 'edit' && name) return editTarget()
  const listing = op === 'list' || op === 'agents' ? inventoryFilter(args) : undefined
  const fleet = await inventory()
  if (op === 'list' || op === 'show') await addUsers(fleet)
  const rows = environmentRows(fleet, targets)
  if (listing) {
    const matches = (text: string, status: string) => matchesInventory(text, status, listing.query, listing.state)
    if (op === 'list') return rows.filter(r => matches(environmentSearch(r), r.state))
    const unreadable = (fleet.unreadableAgents ?? []).map(a => ({ ...a, state: 'unreadable' }))
      .filter(a => matches([a.name, a.filePath, a.problem].join(' '), a.state))
    const agents = (fleet.agents ?? []).map(a => {
      const names = targetNames(a.targets)
      return { ...a, targetNames: a.targets.map(t => names.get(t) ?? t), state: rows.find(r => r.name === a.workspace)?.state ?? 'absent' }
    }).filter(a => matches([a.name, a.id, a.workspace, networkLabel(a.activeNetwork), ...a.targets, ...a.targetNames].join(' '), a.state))
    return [...agents, ...unreadable]
  }
  if (op === 'show' && name) {
    const named = rows.filter(r => r.name === name)
    if (named.length > 1) throw new Error('Several environments are named ' + name + '. Use an ID: ' + named.map(r => r.id).join(', '))
    const row = named[0] ?? rows.find(r => r.id === name)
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
  if (op === 'agent' && name) return withAgent(name, id => editAgent(id, fields(rest)))
  if (op === 'cp' && name) {
    const [from, to, extra] = rest
    if (!from || !to || extra) throw new Error('Use adf compute cp AGENT ENVIRONMENT:PATH ENVIRONMENT:PATH.')
    const assigned = pickAgent(name)?.targets ?? []
    const body = parseTransfer(from, to, resolveExecutionTargetAliases(assignedTargets(targets, assigned)))
    const { transfer } = await withAgent(name, id => call<{ transfer: Record<string, unknown> }>('POST', '/agents/' + encodeURIComponent(id) + '/compute/transfer', body, TRANSFER_TIMEOUT_MS))
    return { transfer }
  }
  if (op === 'workdir' && name) return withAgent(name, id => editWorkdirs(id))
  if (op === 'tools' && name) return withAgent(name, id => editTools(id, fields(rest)))
  if (op === 'desktop' && name) {
    const agent = pickAgent(name)
    if (!agent || rest.length) throw new Error('Choose one agent from adf compute agents.')
    if (!agent.desktop) throw new Error(shown(agent.name) + ' has no desktop. It needs workspace=private and desktop=on.')
    const info = await call<BrowserSessionInfo>('GET', '/compute/browser-info?' + new URLSearchParams({ agentName: agent.name, agentId: agent.id }))
    return { ...info, url: info.hostPort === null ? null : 'http://127.0.0.1:' + info.hostPort + '/vnc.html?autoconnect=1&resize=scale&reconnect=1',
      note: 'Open it in a browser on the runtime’s computer. The address is not reachable from other computers. The agent can change this page. Open it only if you trust the agent.' }
  }
  throw new Error(COMPUTE_HELP)

  /** The command is the runtime's own offer. Podman's setup refuses any other. */
  /** adf compute network: one agent's limit, or the one new agents of a template start with. */
  async function network() {
    const template = name === '--template'
    const restoreHost = args.includes('--restore-host')
    const [id, ...change] = (template ? rest : args).filter(arg => arg !== '--restore-host')
    if (!id || id.startsWith('--')) throw new Error('Choose an agent or a template ID. See adf compute help.')
    const edit = change.length ? networkEdit(change) : undefined
    if (restoreHost && (template || !edit || !['unlimited', 'inherit'].includes(edit.mode))) {
      throw new Error('Use --restore-host only with adf compute network AGENT unlimited or inherit.')
    }
    if (edit?.mode === 'allowlist') await call('POST', '/compute/network/check', edit)
    if (template) {
      const path = '/templates/' + encodeURIComponent(id)
      const read = async () => (await call<{ contents: { network?: NetworkRule } }>('GET', path)).contents.network
      if (edit?.mode === 'inherit') throw new Error('A template has its own limit. Use unlimited, allowlist or offline.')
      if (edit) {
        const [before, after] = [await read(), effectiveNetwork(edit)]
        confirm(networkGain('New agents of ' + shown(id), before, after) || 'New agents of ' + shown(id) + ' will start with: ' + summarizeNetwork(after) + '.')
        if (after) await call('PUT', path + '/files', { path: NETWORK_FILE, content: JSON.stringify(after) })
        else if (before) await call('DELETE', path + '/files?path=' + encodeURIComponent(NETWORK_FILE))
      }
      return { template: id, network: describeNetwork(await read()), appliesTo: 'New agents' }
    }
    const find = async (key: string) => {
      const found = await inventory()
      const agent = pickAgent(key, found.agents ?? [])
      if (!agent) throw new Error('Choose one agent from adf compute agents.')
      return { found, agent }
    }
    let { found, agent } = await find(id)
    let note = ''
    if (edit) {
      const base = await settings()
      const { after, gain, note: kept } = networkChange(agent, edit, base, shown)
      note = kept
      ask(gain || 'After the runtime restarts, the network limit of ' + shown(agent.name) + ' will be: ' + summarizeNetwork(after) + '.')
      await save({ networkEdit: { agentId: agent.id, rule: edit } }, { base, found, host: restoreHost, hint: 'The new default takes effect after the runtime restarts.' })
      ;({ found, agent } = await find(agent.id))
    }
    const next = effectiveNetwork(agent.savedNetwork, agent.templateNetwork)
    return { id: agent.id, network: describeNetwork(agent.activeNetwork), afterRestart: describeNetwork(next),
      ...(agent.templateNetwork && { fromAgentFile: describeNetwork(agent.templateNetwork) }),
      restartRequired: describeNetwork(next) !== describeNetwork(agent.activeNetwork), ...(note && { note }) }
  }

  async function setup(step: string) {
    if (rest.length || !SETUP_STEPS.includes(step)) throw new Error('Use adf compute setup ' + SETUP_STEPS.join('|') + '.')
    const run = (body: object) => call<ComputeSetupResult>('POST', '/compute/setup', body)
    if (step === 'check') return run({ step })
    if (step !== 'install') { confirm(); return run({ step }) }
    const check = await run({ step: 'check' })
    const found = check.availability
    if (!found) throw new Error('The runtime did not report how to install Podman.')
    if (found.available) return check
    const missing = found.prerequisites.find(p => !p.installed)
    if (missing) {
      throw new Error('Podman needs ' + missing.name + ' first. Set it up on the runtime’s computer'
        + (missing.requiresReboot ? ' and restart it' : '') + ': ' + (missing.installCommand ?? missing.docsUrl ?? missing.name))
    }
    const method = found.installMethods.find(m => m.autoRunnable && m.command)
    if (!method) {
      throw new Error('ADF cannot install Podman on this runtime. On its computer: '
        + (found.installMethods.map(m => m.command || m.url).filter(Boolean).join(' or ') || 'install Podman') + '.')
    }
    confirm('This runs on the runtime’s computer:\n  ' + method.command)
    return { command: method.command, ...await run({ step, installCommand: method.command }) }
  }

  /** Other runtimes on that computer using a container. An older daemon has no such route. */
  async function addUsers(found: ComputeInventory) {
    const names = found.containers.filter(c => c.managed).map(c => c.name)
    if (!names.length) return
    const { users } = await call<{ users?: Record<string, string[]> }>('GET', '/compute/users?names=' + encodeURIComponent(names.join(','))).catch(() => ({ users: undefined }))
    for (const c of found.containers) if (users?.[c.name]?.length) c.users = users[c.name]
  }

  async function editTarget() {
    const target = find(name)
    if (!target) throw new Error('Choose an alias from adf compute targets.')
    const changes = fields(rest)
    if (!rest.length || Object.keys(changes).some(k => k !== 'name' && k !== 'cwd')) throw new Error('Use adf compute edit ALIAS [name=NAME] [cwd=/path].')
    // Assignments hold the ID. Pin the alias too: without a stored one it follows the name.
    const alias = aliases.find(t => t.target.id === target.id)!.alias
    const edited: ExecutionTarget = { ...target, alias,
      ...(changes.name !== undefined && { name: changes.name.trim() }), ...(changes.cwd !== undefined && { workdir: changes.cwd }) }
    if (!isExecutionTarget(edited)) throw new Error('Use a name that is not empty and an absolute path such as cwd=/work.')
    if (edited.workdir !== target.workdir) {
      const found = await inventory()
      confirm('This moves the working directory of ' + shown(target.name) + ' (' + alias + ') from ' + shown(target.workdir) + ' to ' + shown(edited.workdir) + '.\n'
        + [usersOf(target, found), uncheckedAgents(found)].filter(Boolean).join('\n'))
      await call('POST', '/compute/execution-targets/test', edited)
    }
    await replaceTarget(target, edited)
    return edited
  }

  function usersOf(target: ExecutionTarget, found: ComputeInventory): string {
    const users = (found.agents ?? []).filter(a => a.targets.some(t => registeredEndpoint(t) === target.id)).map(a => a.name)
    return users.length ? 'Agents that use it: ' + list(users) + '.' : 'No agent is known to use it.'
  }

  /** Settings store the whole list and have no revision: read it again right before the write. */
  async function replaceTarget(target: ExecutionTarget, next?: ExecutionTarget) {
    const now = await settings()
    const latest = now.executionTargets ?? []
    const stored = latest.find(t => t.id === target.id)
    if (JSON.stringify(stored) !== JSON.stringify(target)) {
      throw new Error('Another client ' + (stored ? 'changed ' : 'removed ') + shown(target.name) + ' in the meantime. Nothing was saved. See adf compute targets.')
    }
    await save({ executionTargets: latest.flatMap(t => t.id !== target.id ? [t] : next ? [next] : []) },
      { base: now, hint: 'To choose another, first use adf compute agent AGENT default=ALIAS.' })
  }

  function pickAgent(key: string, agents: ComputeAgent[] = fleet.agents ?? []): ComputeAgent | undefined {
    const named = agents.filter(a => a.name === key)
    const agent = agents.find(a => a.id === key)
    if (!agent && named.length > 1) throw new Error('Several agents are named ' + key + '. Use an ID: ' + named.map(a => a.id).join(', '))
    return agent ?? named[0]
  }

  /**
   * Runs `work` with the agent's file held open by this command. Also when it is
   * open already: whoever has it open can close it, and a running agent can stop,
   * between the inventory and the requests of `work`.
   */
  async function withAgent<T>(key: string, work: (id: string) => Promise<T>): Promise<T> {
    const agent = pickAgent(key)
    if (!agent?.filePath) return work(agent?.id ?? key)
    const { sessionId } = await call<{ sessionId: string }>('POST', '/client/sessions', { client: 'adf compute', version: '1' })
    const session = '/client/sessions/' + encodeURIComponent(sessionId)
    try {
      const held = await call<{ agentId: string; needsPassword?: boolean }>('POST', session + '/documents', { filePath: agent.filePath })
      // A running agent works without its file password.
      if (held.agentId !== agent.id || (held.needsPassword && agent.closed)) throw new Error('Open and unlock this agent in Studio first.')
      return await work(agent.id)
    } finally {
      // Only tidies up: the daemon closes the file when the session ends or
      // expires, and a long copy outlives it. A failure here says nothing about the work.
      await call('DELETE', session).catch(() => {})
    }
  }

  /** The names one agent uses for the external targets among `ids`, by ID, as the runtime resolves them. */
  function targetNames(ids: string[]): Map<string, string> {
    return new Map(resolveExecutionTargetAliases(assignedTargets(targets, ids)).map(({ alias, target }) => [target.id, alias]))
  }

  function agentWorld(): ComputeWorld {
    return { settings: current, policy: fleet.policy ?? POLICY_DEFAULTS }
  }

  async function agentConfig(id: string) {
    const url = '/agents/' + encodeURIComponent(id) + '/config'
    const { config, revision } = await call<{ config: AgentConfig; revision: number }>('GET', url)
    const before = config.compute
    /** `chosen` is the owner's default=. */
    return { config, write: (next: AgentConfig, chosen?: string) => {
      if (!Number.isInteger(revision)) throw new Error('Update the daemon before editing agent settings safely.')
      approve(defaultChanges([{ name: config.name, before, after: next.compute }], agentWorld(), agentWorld()), { chosen, hint: 'Name another with default=ALIAS.' })
      return call('PUT', url + '?baseRevision=' + revision, next)
    } }
  }

  async function editTools(id: string, changes: Record<string, string>) {
    for (const [tool, state] of Object.entries(changes)) {
      if (!AGENT_TOOLS.includes(tool) || !Object.hasOwn(TOOL_STATES, state)) throw new Error('Use compute_exec or fs_transfer = ' + Object.keys(TOOL_STATES).join('|') + '.')
    }
    const { config, write } = await agentConfig(id)
    const granted: string[] = []
    const { deduped } = dedupeToolDeclarations(config.tools ?? [])
    const tools = AGENT_TOOLS.map((tool): ToolDeclaration => {
      const before = deduped.find(t => t.name === tool) ?? { name: tool, enabled: false, visible: false }
      const state = changes[tool]
      if (state === undefined) return before
      const enabled = state === 'on' || state === 'approval'
      if (before.locked && enabled !== before.enabled) throw new Error(tool + ' is locked. Unlock it in Studio or with /tools in the terminal app first.')
      const after = enabled ? { ...before, enabled, visible: before.locked ? before.visible : true, restricted: state === 'approval' || undefined }
        : { ...before, enabled, restricted: state === 'off' ? before.restricted : undefined }
      if (enabled && (!before.enabled || (after.visible && !before.visible) || (before.restricted && !after.restricted))) granted.push(tool + '=' + state)
      return after
    })
    if (granted.length) ask('This gives ' + shown(config.name) + ' more access: ' + granted.join(', ') + '.')
    if (Object.keys(changes).length) {
      const declared = config.tools ?? []
      const changed = tools.filter(t => Object.hasOwn(changes, t.name))
      await write({ ...config, tools: [
        ...declared.map(t => changed.find(n => n.name === t.name) ?? t),
        ...changed.filter(t => !declared.some(d => d.name === t.name)),
      ] })
    }
    return { id: config.id, tools: Object.fromEntries(tools.map(t => {
      const state = t.enabled ? t.restricted ? 'approval' : 'on' : t.restricted ? 'off' : 'blocked'
      return [t.name, { state, effect: TOOL_STATES[state], visible: !!t.visible, locked: !!t.locked }]
    })) }
  }

  async function editWorkdirs(id: string) {
    const [action, key, ...more] = rest
    const usage = 'Use adf compute workdir AGENT [add ALIAS NAME /path | remove NAME] [default=ALIAS].'
    // One whose endpoint is gone has no name: only its ID finds it.
    const registered = (ids: string[]) => {
      const names = targetNames(ids)
      return ids.filter(t => registeredEndpoint(t) !== t)
        .map(t => ({ id: t, base: registeredEndpoint(t), alias: names.get(t) ?? t, workdir: t.slice(t.indexOf(':/') + 1) }))
    }
    if (!action) {
      const { config } = await agentConfig(id)
      return { id: config.id, workdirs: registered(configuredTargetIds(config.compute) ?? []), ...targetsNote(config.compute) }
    }
    const words = action === 'add' ? more.splice(0, 2) : []
    const changes = fields(more)
    if (Object.keys(changes).some(k => k !== 'default')) throw new Error(usage)
    if (action === 'add' && key && words.length === 2) {
      const [alias, path] = words
      const target = find(key)
      if (!target) throw new Error('Choose an alias from adf compute targets.')
      if (alias === 'vfs') throw new Error('vfs is the name of the agent’s own files. Use another name.')
      const added = target.id + '#' + alias + ':' + path
      if (changes.default === alias) changes.default = added
      if (!targetRegistration(added)) throw new Error('Use a name of lowercase letters, digits and dashes, and an absolute path such as /logs.')
      const result = await editAgent(id, changes, ids => {
        // The resolver numbers a name that is taken: then it differs from the one this directory gets alone.
        const name = targetNames([target.id, added]).get(added)
        if (ids.includes(added) || targetNames([...ids, target.id, added]).get(added) !== name) throw new Error('The name ' + name + ' is already in use for this agent.')
        if (!ids.includes(target.id)) ask('This also lets the agent run commands on ' + shown(target.name) + ' (' + targetNames([target.id]).get(target.id) + ').')
        return withRegistrationBases([...ids, added])
      })
      return { ...result, workdirs: registered(result.compute.allowed_targets ?? []) }
    }
    if (action === 'remove' && key) {
      return editAgent(id, changes, ids => {
        const exact = registered(ids).filter(r => r.alias === key || r.id === key)
        const matches = exact.length ? exact : registered(ids).filter(r => registeredName(r.alias) === key)
        if (matches.length > 1) throw new Error('Several working directories are named ' + key + '. Use one of ' + matches.map(r => r.alias).join(', ') + '.')
        if (!matches.length) throw new Error('No working directory named ' + key + '. Registered: ' + (registered(ids).map(r => r.alias).join(', ') || 'none') + '.')
        return ids.filter(t => t !== matches[0].id)
      })
    }
    throw new Error(usage)
  }

  async function editAgent(id: string, changes: Record<string, string>, editTargets?: (ids: string[]) => string[]) {
    const restricted = fleet.agents?.find(a => a.id === id && a.activeNetwork)
    if (restricted && (editTargets || ['workspace', 'targets', 'default', 'host'].some(key => changes[key] !== undefined))) {
      throw new Error(shown(restricted.name) + ' has a network limit (' + networkLabel(restricted.activeNetwork) + '), so its commands run in its private workspace only. Change the limit first: adf compute network ' + shown(id))
    }
    const { config, write } = await agentConfig(id)
    const editing = !!editTargets || Object.keys(changes).length > 0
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
    const own = resolveExecutionTargetAliases(assignedTargets(targets, configuredTargetIds(original) ?? []))
    const resolve = (key: string, named = own) => {
      if (BUILT_IN_COMPUTE_TARGETS.some(t => t === key)) return key
      const listed = rows.filter(r => r.external && (r.id === key || r.name === key))
      const target = named.find(t => t.alias === key || t.target.id === key)?.target ?? listed[0]?.external
      if (listed.length > 1 && !named.some(t => t.target === target)) throw new Error('Several environments are named ' + key + '. Use an ID: ' + listed.map(r => r.id).join(', '))
      if (!target) throw new Error('Unknown target ' + key)
      return target.id
    }
    // Without another target to keep, host=off only takes the access away and leaves the list.
    if (changes.host !== undefined && changes.targets === undefined && changes.default === undefined
      && (inheritsWorkspace(c) || (!toggle(changes.host) && configuredTargetIds(c)?.every(t => t === 'host')))) {
      c.host_access = toggle(changes.host)
    } else if (editTargets || changes.targets !== undefined || changes.default !== undefined || changes.host !== undefined) {
      const { policy } = agentWorld()
      const previous = commandTargets(c, policy)
      let ids = changes.targets === undefined ? previous : withRegistrationBases(csv(changes.targets).map(t => resolve(t)))
      if (editTargets) ids = editTargets(ids)
      if (changes.host !== undefined) ids = toggle(changes.host) ? [...ids, 'host'] : ids.filter(t => t !== 'host')
      ids = [...new Set(ids)]
      const hostChanged = changes.host !== undefined || previous.includes('host') !== ids.includes('host')
      const hostAccess = hostChanged ? ids.includes('host') : c.host_access
      if (!ids.length || ids.length > 20) throw new Error('Choose 1–20 targets.')
      const defaultTarget = changes.default === undefined ? standingDefault(original, c.default_target ?? c.target, ids, agentWorld())
        : resolve(changes.default, [...resolveExecutionTargetAliases(assignedTargets(targets, ids)), ...own])
      if (!defaultTarget) {
        const left = list(ids.map(t => targetNames(ids).get(t) ?? t))
        throw new Error('Only targets on the runtime’s own computer are left: ' + left + '. To run commands there by default, name one, as in default=' + shown(targetNames(ids).get(ids[0]) ?? ids[0]) + '.')
      }
      if (!ids.includes(defaultTarget)) throw new Error('Default must be assigned.')
      const enabled = changes.targets === undefined ? privateWorkspace(c, policy) : ids.includes('isolated')
      c = { ...c, enabled, host_access: hostAccess, allowed_targets: ids, default_target: defaultTarget }
      delete c.target
    }
    if (changes.desktop !== undefined) c.browser = toggle(changes.desktop)
    if (changes.pip !== undefined) {
      const pip = csv(changes.pip)
      if (pip.length > 100) throw new Error('Choose up to 100 Python packages.')
      c.packages = { ...c.packages, pip }
    }
    if ((configuredTargetIds(c)?.length ?? 0) > 20) throw new Error('Choose up to 20 targets.')
    // One check for every edit above: a new grant, or an MCP-only grant that now reaches commands.
    const opened = [...(routesHost(c) && !routesHost(original) ? ['commands'] : []), ...(c.host_access && !original?.host_access ? ['MCP servers'] : [])]
    if (opened.length) ask('This lets ' + shown(config.name) + ' run ' + opened.join(' and ') + ' on the host.')
    if (editing) await write({ ...config, compute: c }, changes.default === undefined ? undefined : c.default_target)
    const shared = editing ? [] : rows.filter(r => r.assigned.length > 1 && r.assigned.some(a => a.id === config.id))
    return { id: config.id, compute: c, ...targetsNote(c),
      ...(restricted && { activeNetwork: restricted.activeNetwork, activeTargets: restricted.targets }),
      access: config.locked_fields?.includes('compute') ? 'locked' : 'self-managed',
      ...(shared.length && { alsoUsedBy: Object.fromEntries(shared.map(r => [shown(r.name), r.assigned.filter(a => a.id !== config.id).map(a => a.name)])) }) }
  }
}

/** Names and texts in a result as formatCompute prints them, for a view that draws its own rows. */
export function printableResult<T>(value: T): T {
  if (typeof value === 'string') return shown(value) as T
  if (Array.isArray(value)) return value.map(printableResult) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [shown(k), printableResult(v)])) as T
  return value
}

/** JSON for a terminal: JSON.stringify leaves C1, bidi and invisible characters as they are. */
export function computeJson(result: unknown): string {
  return (JSON.stringify(result, null, 2) ?? 'null').replace(new RegExp(UNSAFE_DISPLAY_CHARS.source, 'gu'), char =>
    char === '\n' ? char : Array.from({ length: char.length }, (_, i) => '\\u' + char.charCodeAt(i).toString(16).padStart(4, '0')).join(''))
}

export function formatCompute(result: unknown): string {
  if (typeof result === 'string') return printable(result.replaceAll('\t', '    '))
  if (Array.isArray(result) && result.length && result.every(row => row?.state)) {
    // Agents are addressed by ID, environments by name.
    return result.map(row => (row.problem ? [row.name, row.problem, row.filePath] : [row.name, ...(row.kind ? [] : [row.id]), row.state, row.kind ?? row.workspace, ...(row.network ? [row.network.label] : []),
      ...(row.activeNetwork ? [networkLabel(row.activeNetwork)] : []),
      list(row.assigned?.map((a: { name: string }) => a.name) ?? row.targetNames ?? row.targets),
      ...(row.users?.length ? ['also used by ' + list(row.users)] : [])]).map(shown).join('  ')).join('\n')
  }
  return computeJson(result)
}
