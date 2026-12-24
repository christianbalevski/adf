import { randomUUID } from 'node:crypto'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import { COMPUTE_TABS, BUILT_IN_COMPUTE_TARGETS, type ComputeAppSettings, type ComputeInventory, type ExecutionTarget, type ExecutionTargetProbeResult } from '../../shared/types/compute.types'
import { effectiveContainerMemoryMb } from '../../shared/constants/compute-defaults'
import { commandTargets, inheritsWorkspace, POLICY_DEFAULTS, privateWorkspace, validatePolicy, withWorkspace } from '../../shared/utils/compute-policy'
import { isExecutionTarget, nextExecutionTargetAlias, resolveExecutionTargetAliases, withRegistrationBases } from '../../shared/utils/compute-targets'
import { environmentRows, environmentSearch, matchesInventory } from '../../shared/utils/compute-inventory'

export const COMPUTE_HELP = [
  'adf compute [list|agents] [search] [--state running|stopped|failed|unknown]',
  'adf compute show NAME [' + COMPUTE_TABS.join('|') + ']',
  'adf compute start|stop|restart NAME... [--yes]  (confirm stop, restart and bulk actions)',
  'adf compute rebuild|remove NAME --yes  (erases workspace and browser data)',
  'adf compute setup [check|install|machine_init|machine_start] [--yes]',
  'adf compute settings [key=value ...] [--yes]',
  '  workspace=shared|private backend=podman|vm vmMonitor=firecracker|jailer|qemu',
  '  vmImage=ID vmNetwork=none|public vmAgents=ID,... containerAgents=ID,...',
  '  maxStarts=2 maxRunning=0 idleMinutes=15 warm=0 (restart runtime after policy changes)',
  '  machineCpus machineMemoryMb containerMemoryMb containerImage containerPackages hostAccessEnabled mcpOnHost revoke',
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
  return Object.fromEntries(args.map(arg => {
    const i = arg.indexOf('=')
    if (i < 1) throw new Error('Expected key=value. See adf compute help.')
    return [arg.slice(0, i), arg.slice(i + 1)]
  }))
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
  const save = (value: Partial<ComputeAppSettings>) => call('PUT', '/settings/compute', { value })
  const current = await settings()
  const targets = current.executionTargets ?? []
  const aliases = resolveExecutionTargetAliases(targets)
  const find = (key: string) => aliases.find(t => t.alias === key || t.target.id === key)?.target
  if (op === 'settings') {
    const policy = { ...POLICY_DEFAULTS, ...current.policy }
    if (!name) return { ...current, policy, active: (await inventory()).policy }
    const patch: Partial<ComputeAppSettings> = {}
    for (const [key, value] of Object.entries(fields(args))) {
      if (Object.hasOwn(policy, key)) {
        const original = policy[key as keyof typeof policy]
        Object.assign(policy, { [key]: Array.isArray(original) ? csv(value) : typeof original === 'number' ? Number(value) : value })
        if (key === 'vmNetwork' && value === 'public') confirm()
        patch.policy = policy
      } else if (key === 'hostAccessEnabled' || key === 'mcpOnHost') {
        if (toggle(value)) confirm()
        patch[key] = toggle(value)
        if (key === 'mcpOnHost' && patch[key]) patch.hostAccessEnabled = true
      } else if (key === 'revoke') {
        patch.hostApproved = current.hostApproved.filter(v => v !== value)
        patch.hostApprovedSources = { ...current.hostApprovedSources }
        delete patch.hostApprovedSources[value]
      } else if (key === 'containerPackages') patch.containerPackages = csv(value)
      else if (key === 'containerImage' && value.trim()) patch.containerImage = value.trim()
      else if (key === 'containerMemoryMb' && effectiveContainerMemoryMb(value) !== null) patch.containerMemoryMb = Number(value)
      else if (key === 'machineMemoryMb' || key === 'machineCpus') {
        const n = Number(value)
        if (!Number.isInteger(n) || (key === 'machineCpus' ? n < 1 || n > 16 : n < 512 || n > 32768)) throw new Error('Invalid ' + key)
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
    await save({ executionTargets: [...targets, target] })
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
  const fleet = await inventory()
  const rows = environmentRows(fleet, targets)
  if (op === 'list' || op === 'agents') {
    const state = args.indexOf('--state')
    const filter = state < 0 ? 'all' : args.splice(state, 2)[1]
    const matches = (text: string, status: string) => matchesInventory(text, status, args.join(' '), filter)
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
    let c = config.compute ?? { enabled: false }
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
      if (toggle(changes.host) && !c.host_access) confirm()
      c.host_access = toggle(changes.host)
    } else if (changes.targets !== undefined || changes.default !== undefined || changes.host !== undefined) {
      const policy = fleet.policy ?? POLICY_DEFAULTS
      const previous = commandTargets(c, policy)
      let ids = changes.targets === undefined ? previous : withRegistrationBases(csv(changes.targets).map(resolve))
      if (changes.host !== undefined) ids = toggle(changes.host) ? [...ids, 'host'] : ids.filter(t => t !== 'host')
      ids = [...new Set(ids)]
      const hostChanged = changes.host !== undefined || previous.includes('host') !== ids.includes('host')
      const hostAccess = hostChanged ? ids.includes('host') : c.host_access
      if (hostAccess && !config.compute?.host_access) confirm()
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
    if (rest.length) await call('PUT', url + '?baseRevision=' + revision, { ...config, compute: c })
    return { id: config.id, compute: c, access: config.locked_fields?.includes('compute') ? 'locked' : 'self-managed' }
  }
}

export function formatCompute(result: unknown): string {
  if (typeof result === 'string') return result
  if (Array.isArray(result) && result.length && result.every(row => row?.state)) {
    return result.map(row => [row.name, row.state, row.kind ?? row.workspace, ...(row.network ? [row.network.label] : []),
      row.assigned?.map((a: { name: string }) => a.name).join(', ') ?? row.targets.join(', ')].join('  ')).join('\n')
  }
  return JSON.stringify(result, null, 2)
}
