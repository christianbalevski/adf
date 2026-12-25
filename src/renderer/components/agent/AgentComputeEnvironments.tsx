import { describeNetwork, type NetworkRule } from '../../../shared/utils/agent-network'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { AdfApi } from '../../../preload/api'
import type { AgentConfig, ComputeConfig } from '../../../shared/types/adf-v02.types'
import type { ContainerPhaseEvent, ContainerSummary, ExecutionTarget, PodmanAvailability } from '../../../shared/types/compute.types'
import { defaultChanges, defaultPlace, describeDefaultChanges, movesDefault, standingDefault, type ComputeWorld } from '../../../shared/utils/compute-defaults'
import { externalNetwork, guestNetwork, podmanNetwork } from '../../../shared/utils/compute-inventory'
import { POLICY_DEFAULTS, commandTargets, inheritsWorkspace, privateWorkspace, routesHost, usesVm, withWorkspace } from '../../../shared/utils/compute-policy'
import { quoted } from '../../../shared/utils/compute-target'
import { shownList } from '../../../shared/utils/review-text'
import { assignedTargets, registeredEndpoint, resolveExecutionTargetAliases, targetEndpoint } from '../../../shared/utils/compute-targets'
import { HOST_ACCESS_CONFIRM, useConfirm } from '../common/ConfirmDialog'
import { InfoHint } from '../common/DocsLink'
import { writeSettings } from '../settings/settings-save'

interface Props {
  config: AgentConfig
  /** The agent as the owner knows it: its file name. */
  name: string
  targets: ExecutionTarget[]
  api?: AdfApi
  machine: string
  template?: boolean
  onChange: (compute: ComputeConfig) => void
  onHostPermission: (enabled: boolean) => void
  /** Whether the agent has a network limit, once known. */
  onNetworkLimit?: (limited: boolean) => void
  onEnableCommands: () => void
  onSettings: () => void
}

interface Snapshot {
  network?: NetworkRule
  availability: PodmanAvailability
  containers: ContainerSummary[]
  policy?: import('../../../shared/types/compute.types').ComputePolicy
  hostAllowed: boolean
}

export interface EnvironmentStatus {
  text: string
  detail?: string
  action?: 'settings' | 'start' | 'host' | 'agent'
  actionLabel?: string
  container?: string
}

/** Display state only. Permission comes from the existing config; readiness from the runtime. */
export function environmentStatus(id: string, allowed: boolean, agentId: string, snapshot: Snapshot | null, phase?: ContainerPhaseEvent, compute?: ComputeConfig): EnvironmentStatus {
  if (allowed && compute && ((id === 'host' && !compute.host_access) || (id === 'isolated' && !compute.enabled))) return { text: 'Disabled in agent config', action: 'agent', actionLabel: 'Enable for this agent' }
  if (!snapshot) return { text: 'Status unavailable' }
  if (id === 'host') return snapshot.hostAllowed
    ? { text: 'Available' }
    : { text: 'Blocked by runtime settings', action: 'host', actionLabel: 'Review host access' }
  if (id !== 'shared' && id !== 'isolated') return { text: 'User-managed', action: 'settings', actionLabel: 'Check in Settings' }
  const a = snapshot.availability
  if (!a.available) return { text: 'Podman unavailable', detail: a.error, action: 'settings', actionLabel: 'Set up Podman' }
  if (a.machineRequired && !a.machineRunning) return { text: a.machineExists ? 'Podman machine stopped' : 'Podman not set up', action: 'settings', actionLabel: 'Open setup' }
  const container = snapshot.containers.find((c) => c.managed && (id !== 'isolated' || !snapshot.policy || c.name.startsWith('adf-fc-') === usesVm(agentId, snapshot.policy)) && (id === 'shared' ? c.scope === 'shared' : c.scope === 'dedicated' && c.agentId === agentId))
  if (phase?.phase === 'provisioning' || phase?.phase === 'starting') return { text: phase.phase === 'provisioning' ? 'Setting up' : 'Starting', detail: phase.detail }
  if (phase?.phase === 'failed' || container?.state === 'failed') return { text: 'Setup failed', detail: phase?.detail ?? container?.error, action: 'settings', actionLabel: 'Review in Settings' }
  if (phase?.phase === 'absent' || (!container && !phase)) return { text: 'Not created', detail: id === 'isolated' ? 'Created on first use.' : undefined, action: 'settings', actionLabel: 'Open Compute settings' }
  if (phase?.phase === 'ready' || (!phase && container?.running)) return { text: 'Running' }
  const name = phase?.containerName ?? container?.name
  if (phase?.phase === 'stopped' || ['stopped', 'exited', 'created'].includes(container?.state ?? '')) return { text: 'Stopped', action: 'start', actionLabel: 'Start', container: name }
  return { text: container?.state || 'Status unavailable', action: 'settings', actionLabel: 'Open Compute settings' }
}

/** Keep the form's existing write shape, including packages, browser and other options. */
export function withAllowedEnvironments(compute: ComputeConfig | undefined, next: string[], defaultTarget: string): ComputeConfig {
  const { target: _legacyTarget, ...current } = compute ?? { enabled: false }
  return { ...current, enabled: next.includes('isolated'), host_access: next.includes('host'), allowed_targets: next, default_target: defaultTarget }
}

/** What an edit does to the place the agent's commands run in by default. `chosen` is the default the owner picks in it. */
export function reviewEdit(agent: { name: string; compute?: ComputeConfig }, next: ComputeConfig, world: ComputeWorld, chosen?: string): { refused?: string; ask?: string; moves?: boolean } {
  const saved = agent.compute?.default_target ?? agent.compute?.target
  const changes = defaultChanges([{ name: agent.name, before: agent.compute, after: next }], world, world)
    .filter(change => !chosen || change.to?.id !== chosen)
  if (changes.some(({ from, to }) => to?.host && !from?.host && to.id !== saved)) return { refused: HOST_NOT_CHOSEN }
  return changes.length > 0 ? { ask: describeDefaultChanges(changes, quoted), moves: changes.some(movesDefault) } : {}
}

/** The config that allows exactly `next`, with the default the agent has or one that is not on the host. Null if there is none. */
export function allowOnly(compute: ComputeConfig | undefined, next: string[], world: ComputeWorld): ComputeConfig | null {
  const target = standingDefault(compute, compute?.default_target ?? compute?.target, next, world)
  return target ? withAllowedEnvironments(compute, next, target) : null
}

const HOST_NOT_CHOSEN = 'This would make the runtime’s own computer the default. Choose it under Default environment first.'

const scrollIntoView = (element: HTMLElement | null): void => { element?.scrollIntoView?.({ block: 'nearest' }) }

/** Unticking an endpoint also removes the working directories registered on it. */
export function withoutEnvironment(allowed: string[], id: string): string[] {
  return allowed.filter(other => other !== id && registeredEndpoint(other) !== id)
}

/** The existing Compute form, with runtime status alongside its permission controls. */
export function AgentComputeEnvironments({ config, name, targets, api, machine, template, onChange, onHostPermission, onNetworkLimit, onEnableCommands, onSettings }: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [phases, setPhases] = useState<Record<string, ContainerPhaseEvent>>({})
  const [loading, setLoading] = useState(!template)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setErrorState] = useState<{ text: string; answers: number } | null>(null)
  /** The answer to something the owner did here. The panel is long, so each one scrolls into view. */
  const setError = useCallback((text: string | null) => setErrorState((last) => text === null ? null : { text, answers: (last?.answers ?? 0) + 1 }), [])
  const [confirmation, confirm] = useConfirm()
  const alive = useRef(false)
  const inFlight = useRef(false)
  const onHostRef = useRef(onHostPermission)
  onHostRef.current = onHostPermission
  const onLimitRef = useRef(onNetworkLimit)
  onLimitRef.current = onNetworkLimit
  const latest = useRef({ compute: config.compute, onChange })
  latest.current = { compute: config.compute, onChange }

  const refresh = useCallback(async () => {
    if (!api || template || inFlight.current) return
    inFlight.current = true
    setLoading(true)
    setPhases({})
    try {
      const [setup, inventory, settings] = await Promise.all([
        api.computeSetup({ step: 'check' }), api.computeListContainers(true), api.getSettings(),
      ])
      if (!alive.current) return
      if (!setup.availability) throw new Error(setup.error || 'Compute status is unavailable.')
      const hostAllowed = settings.compute?.hostAccessEnabled ?? false
      const network = inventory.agents?.find(a => a.id === config.id)?.activeNetwork
      setSnapshot({ network, availability: setup.availability, containers: inventory.containers, policy: inventory.policy, hostAllowed })
      onHostRef.current(hostAllowed)
      onLimitRef.current?.(!!network)
      setErrorState(null)
    } catch (err) {
      if (alive.current) { setSnapshot(null); setErrorState({ text: err instanceof Error ? err.message : String(err), answers: 0 }) }
    } finally {
      inFlight.current = false
      if (alive.current) setLoading(false)
    }
  }, [api, template])

  // This component mounts only while Compute is expanded. No periodic Podman probes.
  useEffect(() => {
    alive.current = true
    const visible = () => { if (!document.hidden) void refresh() }
    visible()
    window.addEventListener('focus', visible)
    document.addEventListener('visibilitychange', visible)
    const unsubscribe = !template ? api?.onContainerPhase((event) => {
      if (event.agentId !== config.id && event.containerName !== 'adf-mcp') return
      setPhases((prev) => ({ ...prev, [event.containerName === 'adf-mcp' ? 'shared' : 'isolated']: event }))
    }) : undefined
    return () => {
      alive.current = false
      unsubscribe?.()
      window.removeEventListener('focus', visible)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [api, config.id, refresh, template])

  const policy = snapshot?.policy ?? POLICY_DEFAULTS
  const allowed = commandTargets(config.compute, policy)
  const isolated = privateWorkspace(config.compute, policy)
  const vm = usesVm(config.id, policy)
  const world = (hostAccessEnabled: boolean): ComputeWorld => ({ settings: { executionTargets: targets, hostAccessEnabled }, policy })
  // Until the runtime answers, count the host as allowed: then a move to it is seen.
  const runtime = world(snapshot?.hostAllowed ?? true)
  const defaultTarget = config.compute?.default_target ?? config.compute?.target ?? defaultPlace(config.compute, runtime)?.id ?? allowed[0]
  const inherits = inheritsWorkspace(config.compute)
  // An inherited target list is a guess until the runtime reports its policy. Don't let an edit save the guess.
  const pending = inherits && !template && !snapshot
  const workspace = inherits ? 'inherit' : isolated ? 'private' : 'shared'
  const privateLabel = vm ? 'Private VM · ' + policy.vmMonitor : 'Private Podman container'
  const existingVm = snapshot?.containers.find(c => c.managed && c.agentId === config.id && c.name.startsWith('adf-fc-'))
  const privateNetwork = !snapshot?.policy ? 'Runtime policy' : vm
    ? guestNetwork(existingVm ? existingVm.vmNetwork : policy.vmNetwork).label
    : podmanNetwork.label
  const managed = [
    { id: 'shared', label: 'Shared Podman container', detail: 'Shared MCP · Network · ' + podmanNetwork.label },
    { id: 'isolated', label: privateLabel, detail: 'Network · ' + privateNetwork },
  ]
  const host = { id: 'host', label: 'Host machine', detail: `Direct access to ${machine} · Host network` }
  const external = resolveExecutionTargetAliases(assignedTargets(targets, allowed)).map(({ target, alias }) => ({ id: target.id, label: target.name, detail: `${alias} · user-managed ${target.engine} · ${targetEndpoint(target)} · Network · ${externalNetwork.label}` }))
  const options = [...managed, host, ...external]
  const missing = allowed.filter((id) => !options.some((o) => o.id === id))
  // The IDs are text of the file, which can be one that is still under review.
  const missingNames = shownList(missing)

  /** Every edit is saved here, so none moves the default unseen, or to the host unless the owner chose it. */
  const saveCompute = async (next: ComputeConfig, chosen?: string) => {
    const { refused, ask, moves } = reviewEdit({ name, compute: config.compute }, next, runtime, chosen)
    if (refused) { setError(refused); return }
    if (ask && !await confirm({
      title: moves ? 'Change where commands run' : 'Change compute targets',
      body: <span className="whitespace-pre-line break-words">{ask}</span>,
      confirmLabel: moves ? 'Change default' : 'Save',
    })) return
    if (!alive.current) return
    if (JSON.stringify(latest.current.compute) !== JSON.stringify(config.compute)) { setError('The agent’s compute settings changed in the meantime. Nothing was saved.'); return }
    setError(null)
    latest.current.onChange(next)
  }
  const updateAllowed = (next: string[]) => {
    if (!next.length) return
    const hostChange = allowed.includes('host') !== next.includes('host')
    if (inherits && hostChange) {
      // The host grant is independent of the runtime default. Keep following it.
      void saveCompute({ ...(config.compute ?? { enabled: false }), host_access: next.includes('host') })
      return
    }
    if (next.length > 20) { setError("Choose up to 20 targets."); return }
    const changed = allowOnly(config.compute, next, runtime)
    if (!changed) { setError(HOST_NOT_CHOSEN); return }
    if (!hostChange) changed.host_access = config.compute?.host_access
    void saveCompute(changed)
  }
  const changeWorkspace = async (choice: typeof workspace) => {
    try {
      const next = withWorkspace(config.compute, choice)
      // An MCP-only host grant can't be expressed while following the runtime default.
      if (routesHost(next) && !routesHost(config.compute) && !await confirm({
        ...HOST_ACCESS_CONFIRM,
        body: 'This agent’s host access covers MCP servers only. Following the runtime default also lets it run commands directly on the host.',
      })) return
      if (!alive.current) return
      await saveCompute(next)
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
  }
  const act = async (id: string, status: EnvironmentStatus) => {
    if (status.action === 'agent') {
      const enabled = allowOnly(config.compute, allowed, runtime)
      if (enabled) await saveCompute(enabled)
      else setError(HOST_NOT_CHOSEN)
      return
    }
    if (status.action === 'settings') { onSettings(); return }
    if (!api || busy) return
    setBusy(id)
    setError(null)
    try {
      if (status.action === 'host') {
        const moves = defaultChanges([{ name, before: config.compute, after: config.compute }], world(false), world(true))
        if (!await confirm({
          ...HOST_ACCESS_CONFIRM, title: `Allow host access on ${machine}`,
          ...(moves.length > 0 && { body: <span className="whitespace-pre-line break-words">{`${HOST_ACCESS_CONFIRM.body}\n${describeDefaultChanges(moves, quoted)}`}</span> }),
        })) return
        if (!alive.current) return
        const result = await writeSettings({ compute: { hostAccessEnabled: true } }, api)
        if (!result.ok) throw new Error(result.error)
        if (!alive.current) return
        setSnapshot((current) => current ? { ...current, hostAllowed: true } : current)
        onHostRef.current(true)
      } else if (status.action === 'start' && status.container) {
        const result = await api.computeStartContainer({ name: status.container })
        if (!result.success) throw new Error(result.error || 'The container could not be started.')
        if (alive.current) await refresh()
      }
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err))
    } finally { if (alive.current) setBusy(null) }
  }
  const renderOption = (option: typeof host) => {
    const checked = allowed.includes(option.id)
    const localServer = targets.some(t => t.id === option.id && t.kind === 'local-server')
    const status = localServer && (!config.compute?.host_access || !snapshot?.hostAllowed)
      ? { text: 'Requires agent and runtime host access' } as EnvironmentStatus
      : environmentStatus(option.id, checked, config.id, snapshot, phases[option.id], { ...config.compute, enabled: isolated })
    return <div key={option.id} className="rounded px-1 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-800">
      <div className="flex items-start gap-2">
        <label className="flex min-w-0 flex-1 items-start gap-2">
          <input type="checkbox" checked={checked} disabled={(checked && withoutEnvironment(allowed, option.id).length === 0) || (pending && option.id !== 'host')}
            onChange={(e) => updateAllowed(e.target.checked ? [...allowed, option.id] : withoutEnvironment(allowed, option.id))}
            className="mt-0.5 rounded text-blue-500" />
          <span className="min-w-0">
            <span className="block text-xs text-neutral-700 dark:text-neutral-300">{option.label}</span>
            <span className="block break-words text-[11px] text-[var(--adf-ui-text-subtle)]">{option.detail}</span>
          </span>
        </label>
        {!template && <span className="max-w-[45%] text-right text-[11px] text-[var(--adf-ui-text-muted)]">{loading ? 'Checking…' : status.text}</span>}
      </div>
      {!template && !loading && <div className="ml-6">
        {status.detail && <p className="break-words text-[11px] text-[var(--adf-ui-text-muted)]">{status.detail}</p>}
        {status.action && <button type="button" disabled={busy !== null} onClick={() => void act(option.id, status)} className="text-[11px] text-blue-600 hover:underline disabled:opacity-50 dark:text-blue-400">{busy === option.id ? 'Working…' : status.actionLabel}</button>}
      </div>}
    </div>
  }

  if (!template && snapshot?.network) return <div className="space-y-1 text-xs">
    <p className="font-medium">{privateLabel} · Network limit</p>
    <p className="break-words">{describeNetwork(snapshot.network)}</p>
    <p>Commands and MCP servers run in the agent’s private workspace only. Shared MCP, the host and other targets are off.</p>
    <button type="button" className="underline" onClick={onSettings}>Manage in Compute → Agents</button>
  </div>
  return <>
    {!template && <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--adf-ui-text-muted)]">
      <span>Runs on {machine}</span>
      <button type="button" disabled={loading || busy !== null} onClick={() => void refresh()} className="text-blue-600 hover:underline disabled:opacity-50 dark:text-blue-400">Refresh status</button>
    </div>}
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span>Workspace</span>
        <span className="text-[var(--adf-ui-text-muted)]">{config.locked_fields?.includes('compute') ? 'Locked' : 'Self-managed'}</span>
      </div>
      <select aria-label="Workspace" className="field-input text-xs" value={workspace}
        onChange={e => void changeWorkspace(e.target.value as typeof workspace)}>
        <option value="inherit">Runtime default{pending ? '' : ' · ' + (policy.workspace === 'shared' ? 'Shared Podman' : privateLabel)}</option>
        <option value="shared">Shared Podman</option>
        <option value="private">{privateLabel}</option>
      </select>
      <p className="text-[11px] text-[var(--adf-ui-text-muted)]">Shared MCP servers stay on adf-mcp. Private installations use this agent’s workspace. The section lock controls self-management through sys_update_config.</p>
    </div>
    {vm && allowed.includes('isolated') && <p className="text-[11px] text-[var(--adf-ui-text-muted)]">
      Guest networking applies only to the private VM. Other enabled targets and shared MCP can still have internet access.{' '}
      <button type="button" className="underline" onClick={onSettings}>Review network access</button>
    </p>}
    <div className="rounded-md border border-neutral-200 p-2 dark:border-neutral-700">{renderOption(host)}<p className="ml-6 text-[11px] text-[var(--adf-ui-text-subtle)]">Host commands use your permissions and bypass container isolation.</p></div>
    {template && <div>{managed.map(renderOption)}</div>}
    {!template && <div className="space-y-1">{managed.filter(t => allowed.includes(t.id)).map(renderOption)}</div>}
    {(external.length > 0 || !template) && <details className="rounded-md border border-neutral-200 dark:border-neutral-700">
      <summary className="flex cursor-pointer list-none items-center justify-between px-2 py-2 text-[10px] font-medium text-neutral-600 dark:text-neutral-400"><span>{targets.every(t => t.engine !== 'ssh') && external.length > 0 ? 'Advanced · External containers' : 'Advanced · Command targets'}</span><span className="font-normal text-[var(--adf-ui-text-subtle)]">{external.filter((o) => allowed.includes(o.id)).length} enabled</span></summary>
      <div className="space-y-1 border-t border-neutral-200 p-2 dark:border-neutral-700">{managed.filter(t => !template && !allowed.includes(t.id)).map(renderOption)}{external.map(renderOption)}<p className="px-1 text-[11px] text-[var(--adf-ui-text-subtle)]">External targets are registered in Settings &gt; Compute and remain user-managed.</p></div>
    </details>}
    <label className="block"><span className="mb-1 block text-[10px] font-medium text-neutral-600 dark:text-neutral-400">Default environment<InfoHint tip="compute_exec uses the default when no target is specified. With multiple environments, the agent may select only from this allowlist." /></span>
      <select value={defaultTarget} disabled={pending} onChange={e => void saveCompute({
        ...withAllowedEnvironments(config.compute, allowed, e.target.value),
        enabled: isolated,
        host_access: config.compute?.host_access,
      }, e.target.value)} className="field-input text-xs">
        {allowed.map((id) => <option key={id} value={id}>{options.find((o) => o.id === id)?.label ?? 'Unavailable target'}</option>)}
      </select>
    </label>
    {!config.tools.some((t) => t.name === 'compute_exec' && t.enabled && t.visible) && <p className="text-[11px] text-[var(--adf-ui-text-muted)]">{config.tools.some((t) => t.name === 'compute_exec' && t.enabled) ? 'Command tool is hidden from the agent.' : 'Command tool is off.'} <button type="button" onClick={onEnableCommands} className="text-blue-600 hover:underline dark:text-blue-400">Enable and show compute_exec</button></p>}
    {missing.map((id, i) => <div key={id} className="break-all text-xs text-[var(--adf-ui-danger)]">Unavailable · {missingNames[i]} <button type="button" disabled={allowed.length === 1} aria-label={'Remove ' + missingNames[i]} className="underline" onClick={() => updateAllowed(allowed.filter(t => t !== id))}>Remove</button></div>)}
    {error && <p key={error.answers} ref={error.answers > 0 ? scrollIntoView : undefined} role="alert" className="scroll-my-4 whitespace-pre-line break-words text-[11px] text-red-500">{error.text}</p>}
    {confirmation}
  </>
}
