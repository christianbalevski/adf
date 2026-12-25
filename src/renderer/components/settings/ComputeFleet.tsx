import { AgentNetworkEditor } from './AgentNetworkEditor'
import { describeNetwork, effectiveNetwork, networkLabel } from '../../../shared/utils/agent-network'
import { useSettingsSave } from './settings-save'
import { useState } from 'react'
import { useAdfFile } from '../../hooks/useAdfFile'
import { useAppStore } from '../../stores/app.store'
import { environmentSearch, matchesInventory, type Environment } from '../../../shared/utils/compute-inventory'
import type { ComputeAgent, UnreadableAgent } from '../../../shared/types/compute.types'
import { useSettingsApi, useSettingsRuntimeId } from './settings-runtime'
import { Button, SegmentedControl, Select, TextInput } from '../ui'
import { containerStopConfirmation, type ContainerDestroyRequest } from './ContainerDestroyDialog'
import { useConfirm } from '../common/ConfirmDialog'

const PAGE_SIZE = 15
type Props = {
  rows: Environment[]
  agents: ComputeAgent[]
  unreadable?: UnreadableAgent[]
  active: string[]
  refresh: () => void
  inspect: (id: string) => void
  destroy: (request: ContainerDestroyRequest) => void
  advisory: string
  /** The environment being rebuilt or removed. Its dialog can be dismissed while Podman works. */
  busyName?: string | null
}

export function ComputeFleet({ rows, agents, unreadable = [], active, refresh, inspect, destroy, advisory, busyName }: Props) {
  const api = useSettingsApi()
  const { commit } = useSettingsSave()
  const [editing, setEditing] = useState('')
  const runtime = useSettingsRuntimeId()
  const { openFile } = useAdfFile()
  const [confirmation, confirm] = useConfirm()
  const [view, setView] = useState<'environments' | 'agents'>('environments')
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState('name')
  const [page, setPage] = useState(0)
  const [checked, setChecked] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [menu, setMenu] = useState('')
  const [probes, setProbes] = useState<Record<string, string>>({})
  const environments = view === 'environments'
  const state = (r?: Environment) => r?.external ? probes[r.id] ?? 'unknown' : r?.state ?? 'absent'
  const managed = new Map(rows.filter(r => !r.external).map(r => [r.name, r]))
  const names = new Map(rows.map(r => [r.external?.id ?? r.name, r.external?.name ?? r.name]))
  const filtered = rows.filter(r => matchesInventory(environmentSearch(r), state(r), query, filter))
    .sort((a, b) => (sort === 'state' ? state(a).localeCompare(state(b)) : 0) || a.name.localeCompare(b.name, undefined, { numeric: true }))
  const people = agents.filter(a => matchesInventory([a.name, a.workspace, a.id, networkLabel(a.activeNetwork), ...a.targets.map(t => names.get(t) ?? t)].join(' '), state(managed.get(a.workspace)), query, filter))
    .sort((a, b) => (sort === 'state' ? state(managed.get(a.workspace)).localeCompare(state(managed.get(b.workspace))) : 0) || a.name.localeCompare(b.name, undefined, { numeric: true }))
  const broken = environments ? [] : unreadable.filter(a => matchesInventory([a.name, a.problem].join(' '), 'unreadable', query, filter))
  const count = environments ? filtered.length : people.length + broken.length
  const last = Math.max(0, Math.ceil(count / PAGE_SIZE) - 1)
  const start = Math.min(last, page) * PAGE_SIZE
  const selected = filtered.filter(r => r.managed && r.state !== 'failed' && r.name !== busyName && checked.includes(r.id))
  const run = async (operation: 'start' | 'stop' | 'restart', items: Environment[], bulk = false) => {
    setMenu('')
    const warnings = items.map(r => containerStopConfirmation(r, r.scope === 'shared', active)).filter(Boolean)
    if ((bulk || operation === 'restart' || warnings.length) && !await confirm({
      title: operation === 'restart' ? 'Restart environment' : operation === 'stop' ? 'Stop environments' : 'Start environments',
      body: [items.map(r => r.name).join(', '), ...warnings].join(' '), confirmLabel: operation === 'stop' ? 'Stop' : operation === 'restart' ? 'Restart' : 'Start', danger: operation !== 'start',
    })) return
    setBusy(true)
    const errors: string[] = []
    for (const { name, running } of items) {
      try {
        if (running && operation !== 'start') {
          const result = await api.computeStopContainer({ name })
          if (!result.success) throw new Error(result.error || 'Stop failed')
        }
        if (operation === 'restart' || (!running && operation === 'start')) {
          const result = await api.computeStartContainer({ name })
          if (!result.success) throw new Error(result.error || 'Start failed')
        }
      } catch (e) { errors.push(name + ' · ' + String(e)) }
    }
    setBusy(false)
    setError(errors.join('\n'))
    setChecked([])
    refresh()
  }
  const test = async (row: Environment) => {
    if (!row.external) return
    setBusy(true)
    setError('')
    try {
      const probe = await api.computeTestExecutionTarget(row.external)
      setProbes(old => ({ ...old, [row.id]: probe.success ? 'running' : probe.running === false ? 'stopped' : 'failed' }))
      if (!probe.success) setError(probe.error || 'Test failed')
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }
  const configure = async (filePath: string) => {
    setError('')
    try {
      const result = await openFile(filePath, runtime ?? undefined)
      // Not opened (or sent to its own window): the agent on screen is still the previous one.
      if (!result?.success) {
        if (result && !('overtaken' in result)) setError(result.error || 'The agent could not be opened.')
        return
      }
      const app = useAppStore.getState()
      app.setShowSettings(false)
      app.setRightPanel('agent')
      app.setAgentSubTab('config')
    } catch (e) { setError(String(e)) }
  }
  const status = (row?: Environment) => {
    const value = state(row)
    return <span title={row?.error ?? row?.status} className="inline-flex items-center gap-1.5 capitalize">
      <span className={'size-1.5 rounded-full ' + (value === 'running' ? 'bg-[var(--adf-ui-success)]' : value === 'failed' ? 'bg-[var(--adf-ui-danger)]' : 'bg-[var(--adf-ui-text-subtle)]')} />
      {value === 'absent' ? 'Not created' : value === 'unknown' ? 'Unchecked' : value}
    </span>
  }
  const line = 'flex flex-wrap items-center gap-3 border-b border-[var(--adf-ui-separator)] px-3 py-2.5 last:border-b-0'
  const muted = 'block truncate text-[11px] text-[var(--adf-ui-text-muted)]'
  const link = 'text-[var(--adf-ui-accent)] hover:underline disabled:opacity-50'
  const action = 'block w-full rounded px-2 py-1.5 text-left hover:bg-[var(--adf-ui-surface-hover)] disabled:opacity-50'
  return <div className="space-y-3 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <SegmentedControl ariaLabel="Compute inventory" value={view} onChange={v => { setPage(0); setView(v); setMenu('') }}
        options={[{ value: 'environments', label: 'Environments (' + rows.length + ')' }, { value: 'agents', label: 'Agents (' + (agents.length + unreadable.length) + ')' }]} />
      <span className={muted}>{rows.filter(r => state(r) === 'running').length} running · {rows.filter(r => state(r) === 'failed').length} failed</span>
      <Button size="compact" onClick={refresh}>Refresh</Button>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <TextInput aria-label="Search compute" className="!w-auto !min-w-40 flex-1" placeholder="Search agents and environments" value={query} onChange={e => { setPage(0); setQuery(e.target.value) }} />
      <Select className="!w-auto" aria-label="Filter status" value={filter} onChange={e => { setPage(0); setFilter(e.target.value) }}>
        <option value="all">All states</option><option value="running">Running</option><option value="stopped">Stopped</option><option value="failed">Failed</option><option value="absent">Not created</option><option value="unknown">Unchecked</option>
      </Select>
      <Select className="!w-auto" aria-label="Sort by" value={sort} onChange={e => setSort(e.target.value)}><option value="name">Name</option><option value="state">Status</option></Select>
    </div>
    {environments && selected.length > 0 && <div className="flex items-center gap-2">
      {selected.length} selected
      <Button size="compact" disabled={busy} onClick={() => run('start', selected, true)}>Start</Button>
      <Button size="compact" disabled={busy} onClick={() => run('stop', selected, true)}>Stop</Button>
      <button className={link} onClick={() => setChecked([])}>Clear</button>
    </div>}
    {error && <p role="alert" className="whitespace-pre-wrap break-words text-[var(--adf-ui-danger)]">{error}</p>}
    <div className="rounded-[var(--adf-ui-container-radius)] border border-[var(--adf-ui-border)]">
      {environments ? filtered.slice(start, start + PAGE_SIZE).map(r => {
        const shared = r.scope === 'shared' || r.name === 'adf-mcp'
        const locked = busy || r.name === busyName
        const assigned = r.assigned.map(a => a.name).join(', ') || r.agentName || r.agentId || (shared ? active.length + ' active agents' : 'Unassigned')
        return <div key={r.id} className={line}>
          <input type="checkbox" aria-label={'Select ' + r.name} disabled={!r.managed || r.state === 'failed' || locked} checked={checked.includes(r.id)}
            onChange={e => setChecked(e.target.checked ? [...checked, r.id] : checked.filter(id => id !== r.id))} />
          <button className="min-w-32 flex-1 text-left" onClick={() => inspect(r.id)}>
            <strong className="block truncate font-medium">{r.external?.name ?? r.name}</strong>
            <span className={muted} title={r.network.description + ' · ' + r.image}>{r.kind} · Network · {r.network.label} · {r.image}</span>
          </button>
          <div className="w-24">{status(r)}{r.outdated && <span className={muted} title={advisory}>Rebuild available</span>}</div>
          <div className="w-32 min-w-0">
            <span title={assigned} className="block truncate">{assigned}</span>
            {!!r.users?.length && <span className={muted} title={r.users.join(', ')}>Also used by {r.users.join(', ')}</span>}
          </div>
          <div className="relative flex w-24 items-center justify-end gap-2">
            {r.external ? <Button size="compact" aria-label={'Test ' + r.name} disabled={busy} onClick={() => test(r)}>Test</Button> : <>
              <button className={link} aria-label={(r.running ? 'Stop ' : 'Start ') + r.name} disabled={locked || !r.managed || r.state === 'failed'} onClick={() => run(r.running ? 'stop' : 'start', [r])}>{r.running ? 'Stop' : 'Start'}</button>
              <Button size="compact" aria-label={'More actions for ' + r.name} aria-expanded={menu === r.id} disabled={locked} onClick={() => setMenu(menu === r.id ? '' : r.id)}>•••</Button>
              {menu === r.id && !locked && <div className="absolute right-0 top-8 z-20 w-40 rounded border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface-raised)] p-1 shadow-lg">
                <button className={action} onClick={() => { setMenu(''); inspect(r.id) }}>View details</button>
                {r.managed && r.running && <button className={action} onClick={() => run('restart', [r])}>Restart</button>}
                <button className={action} onClick={() => { setMenu(''); destroy({ container: r, action: 'rebuild', isShared: shared, activeAgents: shared ? active : [] }) }}>Rebuild</button>
                {!shared && <button className={action} disabled={r.running} onClick={() => { setMenu(''); destroy({ container: r, action: 'remove', isShared: false, activeAgents: [] }) }}>Remove</button>}
              </div>}
            </>}
          </div>
        </div>
      }) : people.slice(start, start + PAGE_SIZE).map(a => {
        const workspace = managed.get(a.workspace)
        const pending = describeNetwork(effectiveNetwork(a.savedNetwork, a.templateNetwork)) !== describeNetwork(a.activeNetwork)
        return <div key={a.id} className={line}>
          <div className="min-w-28 flex-1"><strong className="block truncate font-medium" title={a.id}>{a.name}</strong><span className={muted}>{a.closed ? 'Closed · ' : ''}{a.locked ? 'Locked' : 'Self-managed'}{a.host ? ' · Host grant' : ''}</span></div>
          {status(workspace)}
          <div className="flex min-w-28 flex-1 flex-wrap gap-1">
            {[...new Set([a.workspace, ...a.targets.map(t => t === 'isolated' ? a.workspace : t === 'shared' ? 'adf-mcp' : t)])].map(key => {
              const target = managed.get(key) ?? rows.find(r => r.external?.id === key)
              return <button key={key} className={link + ' max-w-full truncate rounded bg-[var(--adf-ui-accent-subtle)] px-1.5 py-0.5'} disabled={!target} onClick={() => target && inspect(target.id)}>{names.get(key) ?? key}</button>
            })}
          </div>
          <div className="flex gap-3 whitespace-nowrap">
            <button className={link} aria-expanded={editing === a.id} aria-label={'Network limit for ' + a.name}
              onClick={() => setEditing(editing === a.id ? '' : a.id)}>
              Network · {networkLabel(a.activeNetwork)}{pending && ' · Restart pending'}
            </button>
            {a.filePath && <button className={link} aria-label={'Configure ' + a.name} onClick={() => configure(a.filePath!)}>Configure</button>}
          </div>
          {editing === a.id && <AgentNetworkEditor key={JSON.stringify(a.savedNetwork)} active={a.activeNetwork}
            inherited={a.templateNetwork} saved={a.savedNetwork} save={async rule => {
              if (await commit({ compute: { networkEdit: { agentId: a.id, rule } } })) refresh()
            }} />}
        </div>
      })}
      {broken.slice(Math.max(0, start - people.length), Math.max(0, start + PAGE_SIZE - people.length)).map(a => <div key={a.filePath ?? a.name} className={line}>
        <div className="min-w-0 flex-1">
          <strong className="block truncate font-medium" title={a.filePath ?? undefined}>{a.name}</strong>
          <span className="block break-words text-[11px] text-[var(--adf-ui-danger)]">{a.problem}</span>
        </div>
      </div>)}
      {!count && <p className="py-6 text-center text-[var(--adf-ui-text-muted)]">{query || filter !== 'all' ? 'No matches.' : environments ? 'No environments yet.' : 'No agents on this runtime.'}</p>}
    </div>
    {last > 0 && <div className="flex items-center justify-end gap-2">
      {start + 1}–{Math.min(start + PAGE_SIZE, count)} of {count}
      <Button size="compact" disabled={!start} onClick={() => setPage(start / PAGE_SIZE - 1)}>Previous</Button>
      <Button size="compact" disabled={page >= last} onClick={() => setPage(page + 1)}>Next</Button>
    </div>}
    {confirmation}
  </div>
}
