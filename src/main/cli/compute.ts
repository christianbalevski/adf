import { randomUUID } from 'node:crypto'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import { COMPUTE_TABS, BUILT_IN_COMPUTE_TARGETS, type BrowserSessionInfo, type ComputeAgent, type ComputeAppSettings, type ComputeInventory, type ComputePolicy, type ComputeSetupResult, type ExecutionTarget, type ExecutionTargetProbeResult } from '../../shared/types/compute.types'
import { effectiveContainerMemoryMb } from '../../shared/constants/compute-defaults'
import { commandTargets, inheritsWorkspace, POLICY_DEFAULTS, privateWorkspace, routesHost, validatePolicy, withWorkspace } from '../../shared/utils/compute-policy'
import { assignedTargets, isExecutionTarget, nextExecutionTargetAlias, resolveExecutionTargetAliases, targetRegistration, withRegistrationBases } from '../../shared/utils/compute-targets'
import { environmentRows, environmentSearch, matchesInventory } from '../../shared/utils/compute-inventory'
import { parseTransfer } from './compute-paths'

const INVENTORY_STATES = ['all', 'running', 'stopped', 'failed', 'absent', 'unknown']
const SETUP_STEPS = ['check', 'install', 'machine_init', 'machine_start']
const AGENT_TOOLS = ['compute_exec', 'fs_transfer']
const TOOL_STATES = ['off', 'approval', 'on']

/** First words of /compute, for the terminal app's completion and usage line. */
export const COMPUTE_COMMANDS = ['help', 'list', 'agents', 'status', 'show', 'cp', 'agent', 'workdir', 'tools', 'desktop', 'settings', 'targets', 'add', 'edit', 'test', 'forget', 'setup', 'start', 'stop', 'restart', 'rebuild', 'remove']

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
  'adf compute targets | test ALIAS | forget ALIAS --yes',
  'adf compute add NAME docker|podman CONTAINER /cwd [CONTEXT] [--follow-name]',
  'adf compute add NAME ssh PROFILE /cwd local-server|remote-server|local-vm|remote-vm',
  'adf compute edit ALIAS [name=NAME] [cwd=/path] [--yes]  (the alias and agent assignments stay)',
  'adf compute agent ID [workspace=inherit|shared|private] [access=locked|self-managed]',
  '  [targets=isolated,shared,ALIAS] [default=ALIAS] [host=on|off] [desktop=on|off] [pip=a,b] [--yes]',
  'adf compute workdir AGENT [add ALIAS NAME /path | remove NAME] [--yes]',
  '  Gives the agent another working directory on a target, under its own name.',
  'adf compute tools AGENT [compute_exec=off|approval|on] [fs_transfer=off|approval|on] [--yes]',
  '  approval asks you before each call the model makes.',
  'adf compute desktop AGENT  (address of its desktop, for a browser on the runtime’s computer)',
  'AGENT is an ID or name. Quote key=value when the value has spaces: "name=Build box".',
  'Host grants, tool grants and public VM networking require --yes. External endpoints use the runtime owner’s credentials.',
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
  const confirm = (what = 'Review the selected runtime and targets.') => { if (!yes) throw new Error(what + '\nRepeat with --yes to confirm.') }
  async function call<T>(method: Parameters<Request>[0], path: string, body?: unknown): Promise<T> {
    const result = await request(method, path, body) as T & { success?: boolean; error?: string }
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
  type Patch = Partial<Omit<ComputeAppSettings, 'policy'>> & { policy?: Partial<ComputePolicy> }
  const save = (value: Patch) => call('PUT', '/settings/compute', { value })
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
        patch.hostApproved = approved.filter(v => !names.includes(v))
        patch.hostApprovedSources = Object.fromEntries(Object.entries(current.hostApprovedSources ?? {}).filter(([v]) => !names.includes(v)))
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
    return { saved: patch, restartRequired: !!patch.policy }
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
  if (op === 'edit' && name) return editTarget()
  const listing = op === 'list' || op === 'agents' ? inventoryFilter(args) : undefined
  const fleet = await inventory()
  if (op === 'list' || op === 'show') await addUsers(fleet)
  const rows = environmentRows(fleet, targets)
  if (listing) {
    const matches = (text: string, status: string) => matchesInventory(text, status, listing.query, listing.state)
    if (op === 'list') return rows.filter(r => matches(environmentSearch(r), r.state))
    return (fleet.agents ?? []).map(a => ({ ...a, state: rows.find(r => r.name === a.workspace)?.state ?? 'absent' }))
      .filter(a => matches([a.name, a.id, a.workspace, ...a.targets].join(' '), a.state))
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
  if (op === 'agent' && name) return withAgent(name, id => editAgent(id, fields(rest)))
  if (op === 'cp' && name) {
    const [from, to, extra] = rest
    if (!from || !to || extra) throw new Error('Use adf compute cp AGENT ENVIRONMENT:PATH ENVIRONMENT:PATH.')
    const assigned = pickAgent(name)?.targets ?? []
    const body = parseTransfer(from, to, resolveExecutionTargetAliases(assignedTargets(targets, assigned)))
    const { transfer } = await withAgent(name, id => call<{ transfer: Record<string, unknown> }>('POST', '/agents/' + encodeURIComponent(id) + '/compute/transfer', body))
    return { transfer }
  }
  if (op === 'workdir' && name) return withAgent(name, id => editWorkdirs(id))
  if (op === 'tools' && name) return withAgent(name, id => editTools(id, fields(rest)))
  if (op === 'desktop' && name) {
    const agent = pickAgent(name)
    if (!agent || rest.length) throw new Error('Choose one agent from adf compute agents.')
    if (!agent.desktop) throw new Error(agent.name + ' has no desktop. It needs workspace=private and desktop=on.')
    const info = await call<BrowserSessionInfo>('GET', '/compute/browser-info?' + new URLSearchParams({ agentName: agent.name, agentId: agent.id }))
    return { ...info, url: info.hostPort === null ? null : 'http://127.0.0.1:' + info.hostPort + '/vnc.html?autoconnect=1&resize=scale&reconnect=1',
      note: 'Open it in a browser on the runtime’s computer. The address is not reachable from other computers.' }
  }
  throw new Error(COMPUTE_HELP)

  /** The command is the runtime's own offer. Podman's setup refuses any other. */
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
    const apply = (t: ExecutionTarget): ExecutionTarget => ({ ...t, alias,
      ...(changes.name !== undefined && { name: changes.name.trim() }), ...(changes.cwd !== undefined && { workdir: changes.cwd }) })
    const edited = apply(target)
    if (!isExecutionTarget(edited)) throw new Error('Use a name that is not empty and an absolute path such as cwd=/work.')
    if (edited.workdir !== target.workdir) {
      const users = ((await inventory()).agents ?? []).filter(a => a.targets.includes(target.id)).map(a => a.name)
      if (users.length) confirm('This moves the working directory of ' + users.join(', ') + ' from ' + target.workdir + ' to ' + edited.workdir + '.')
      await call('POST', '/compute/execution-targets/test', edited)
    }
    const latest = (await settings()).executionTargets ?? []
    if (!latest.some(t => t.id === target.id)) throw new Error('Another client removed ' + alias + '.')
    const saved = latest.map(t => t.id === target.id ? apply(t) : t)
    await save({ executionTargets: saved })
    return saved.find(t => t.id === target.id)
  }

  function pickAgent(key: string): ComputeAgent | undefined {
    const agents = fleet.agents ?? []
    const named = agents.filter(a => a.name === key)
    const agent = agents.find(a => a.id === key)
    if (!agent && named.length > 1) throw new Error('Several agents are named ' + key + '. Use an ID: ' + named.map(a => a.id).join(', '))
    return agent ?? named[0]
  }

  /** A closed file is opened for this command only. */
  async function withAgent<T>(key: string, work: (id: string) => Promise<T>): Promise<T> {
    const agent = pickAgent(key)
    if (!agent?.closed) return work(agent?.id ?? key)
    const { sessionId } = await call<{ sessionId: string }>('POST', '/client/sessions', { client: 'adf compute', version: '1' })
    const session = '/client/sessions/' + encodeURIComponent(sessionId)
    try {
      const held = await call<{ agentId: string; needsPassword?: boolean }>('POST', session + '/documents', { filePath: agent.filePath })
      if (held.agentId !== agent.id || held.needsPassword) throw new Error('Open and unlock this agent in Studio first.')
      return await work(agent.id)
    } finally {
      await call('DELETE', session)
    }
  }

  async function agentConfig(id: string) {
    const url = '/agents/' + encodeURIComponent(id) + '/config'
    const { config, revision } = await call<{ config: AgentConfig; revision: number }>('GET', url)
    return { config, write: (next: AgentConfig) => {
      if (!Number.isInteger(revision)) throw new Error('Update the daemon before editing agent settings safely.')
      return call('PUT', url + '?baseRevision=' + revision, next)
    } }
  }

  async function editTools(id: string, changes: Record<string, string>) {
    for (const [tool, state] of Object.entries(changes)) {
      if (!AGENT_TOOLS.includes(tool) || !TOOL_STATES.includes(state)) throw new Error('Use compute_exec or fs_transfer = ' + TOOL_STATES.join('|') + '.')
    }
    const { config, write } = await agentConfig(id)
    const granted: string[] = []
    const tools = AGENT_TOOLS.map(tool => {
      const before = config.tools?.find(t => t.name === tool) ?? { name: tool, enabled: false, visible: false }
      const state = changes[tool]
      if (state === undefined) return before
      const enabled = state !== 'off'
      if (before.locked && enabled !== before.enabled) throw new Error(tool + ' is locked. Unlock it in Studio or with /tools in the terminal app first.')
      const after = enabled ? { ...before, enabled, visible: before.locked ? before.visible : true, restricted: state === 'approval' || undefined } : { ...before, enabled }
      if (enabled && (!before.enabled || (after.visible && !before.visible) || (before.restricted && !after.restricted))) granted.push(tool + '=' + state)
      return after
    })
    if (granted.length) confirm('This gives ' + config.name + ' more access: ' + granted.join(', ') + '.')
    if (Object.keys(changes).length) {
      const declared = config.tools ?? []
      const changed = tools.filter(t => Object.hasOwn(changes, t.name))
      await write({ ...config, tools: [
        ...declared.map(t => changed.find(n => n.name === t.name) ?? t),
        ...changed.filter(t => !declared.some(d => d.name === t.name)),
      ] })
    }
    return { id: config.id, tools: Object.fromEntries(tools.map(t => [t.name, {
      state: !t.enabled ? 'off' : t.restricted ? 'approval' : 'on', visible: !!t.visible, locked: !!t.locked,
    }])) }
  }

  async function editWorkdirs(id: string) {
    const [action, key, alias, path, extra] = rest
    const registered = (ids: string[]) => ids.flatMap(t => { const r = targetRegistration(t); return r ? [{ id: t, ...r }] : [] })
    if (!action) {
      const { config } = await agentConfig(id)
      return { id: config.id, workdirs: registered(config.compute?.allowed_targets ?? []) }
    }
    if (action === 'add' && key && alias && path && !extra) {
      const target = find(key)
      if (!target) throw new Error('Choose an alias from adf compute targets.')
      const added = target.id + '#' + alias + ':' + path
      if (!targetRegistration(added)) throw new Error('Use a name of lowercase letters, digits and dashes, and an absolute path such as /logs.')
      return editAgent(id, {}, ids => {
        if (resolveExecutionTargetAliases(assignedTargets(targets, ids)).some(t => t.alias === alias)) throw new Error('The name ' + alias + ' is already in use for this agent.')
        if (!ids.includes(target.id)) confirm('This also lets the agent run commands on ' + key + '.')
        return withRegistrationBases([...ids, added])
      })
    }
    if (action === 'remove' && key && !alias) {
      return editAgent(id, {}, ids => {
        const matches = registered(ids).filter(r => r.alias === key || r.id === key)
        if (matches.length > 1) throw new Error('Several working directories are named ' + key + '. Use one of ' + matches.map(r => r.id).join(', '))
        if (!matches.length) throw new Error('No working directory named ' + key + '. Registered: ' + (registered(ids).map(r => r.alias).join(', ') || 'none') + '.')
        return ids.filter(t => t !== matches[0].id)
      })
    }
    throw new Error('Use adf compute workdir AGENT [add ALIAS NAME /path | remove NAME].')
  }

  async function editAgent(id: string, changes: Record<string, string>, editTargets?: (ids: string[]) => string[]) {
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
    const resolve = (key: string) => {
      if (BUILT_IN_COMPUTE_TARGETS.some(t => t === key)) return key
      const target = find(key) ?? rows.find(r => r.external && (r.id === key || r.name === key))?.external
      if (!target) throw new Error('Unknown target ' + key)
      return target.id
    }
    if (changes.host !== undefined && changes.targets === undefined && changes.default === undefined && inheritsWorkspace(c)) {
      c.host_access = toggle(changes.host)
    } else if (editTargets || changes.targets !== undefined || changes.default !== undefined || changes.host !== undefined) {
      const policy = fleet.policy ?? POLICY_DEFAULTS
      const previous = commandTargets(c, policy)
      let ids = changes.targets === undefined ? previous : withRegistrationBases(csv(changes.targets).map(resolve))
      if (editTargets) ids = editTargets(ids)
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
    if (editing) await write({ ...config, compute: c })
    const shared = editing ? [] : rows.filter(r => r.assigned.length > 1 && r.assigned.some(a => a.id === config.id))
    return { id: config.id, compute: c, access: config.locked_fields?.includes('compute') ? 'locked' : 'self-managed',
      ...(shared.length && { alsoUsedBy: Object.fromEntries(shared.map(r => [r.name, r.assigned.filter(a => a.id !== config.id).map(a => a.name)])) }) }
  }
}

export function formatCompute(result: unknown): string {
  if (typeof result === 'string') return result
  if (Array.isArray(result) && result.length && result.every(row => row?.state)) {
    // Agents are addressed by ID, environments by name.
    return result.map(row => [row.name, ...(row.kind ? [] : [row.id]), row.state, row.kind ?? row.workspace, ...(row.network ? [row.network.label] : []),
      row.assigned?.map((a: { name: string }) => a.name).join(', ') ?? row.targets.join(', '),
      ...(row.users?.length ? ['also used by ' + row.users.join(', ')] : [])].join('  ')).join('\n')
  }
  return JSON.stringify(result, null, 2)
}
