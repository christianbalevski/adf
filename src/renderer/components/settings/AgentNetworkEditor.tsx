import { useState } from 'react'
import { NETWORK_LABELS, NETWORK_LIMIT_NOTE, effectiveNetwork, networkGain, networkSites, summarizeNetwork,
  type NetworkEdit, type NetworkRule, type NetworkSetting } from '../../../shared/utils/agent-network'
import { Button, Select, TextInput } from '../ui'
import { useConfirm } from '../common/ConfirmDialog'
import { saveErrorMessage } from '../providers/provider-save'
import { useSettingsApi } from './settings-runtime'

interface Props {
  /** Edits what new agents of a template start with, not one agent. */
  template?: boolean
  saved?: NetworkSetting
  /** The limit in the agent's own file. */
  inherited?: NetworkRule
  active?: NetworkRule
  save: (edit: NetworkEdit) => Promise<void>
}

/** The network limit of one agent or template. The daemon checks the sites before the owner is asked. */
export function AgentNetworkEditor({ template, saved, inherited, active, save }: Props) {
  const savedMode = saved?.mode ?? (inherited ? 'inherit' : 'unlimited')
  const savedSites = saved?.mode === 'allowlist' ? saved.domains : []
  const [mode, setMode] = useState<NetworkEdit['mode']>(savedMode)
  const [text, setText] = useState(savedSites.join(', '))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const api = useSettingsApi()
  const [dialog, confirm] = useConfirm()
  const sites = networkSites(text)
  const edit: NetworkEdit = mode === 'allowlist' ? { mode, domains: sites } : { mode }
  const next = effectiveNetwork(edit, inherited)
  const changed = mode !== savedMode || (mode === 'allowlist' && sites.join() !== savedSites.join())
  const apply = async () => {
    setError('')
    if (edit.mode === 'allowlist') {
      try { await api.computeCheckNetwork(edit) } catch (err) { return setError(saveErrorMessage(err)) }
    }
    // One agent's change is confirmed together with where its commands run (compute-review).
    const gain = template && networkGain('New agents of this template', effectiveNetwork(saved), next)
    if (gain && !await confirm({ title: 'Change the network limit?', body: gain, confirmLabel: 'Save', danger: true })) return
    setBusy(true)
    try { await save(edit) } finally { setBusy(false) }
  }
  return <div className="w-full space-y-2 rounded-lg bg-[var(--adf-ui-surface-hover)] p-3 text-xs">
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex items-center gap-2 font-medium">Network limit
        <Select aria-label="Network limit" value={mode} disabled={busy} onChange={e => setMode(e.target.value as NetworkEdit['mode'])}>
          {inherited && <option value="inherit">{NETWORK_LABELS.inherit}</option>}
          <option value="unlimited">{NETWORK_LABELS.unlimited}</option>
          <option value="allowlist">{NETWORK_LABELS.allowlist}</option>
          <option value="offline">{NETWORK_LABELS.offline}</option>
        </Select>
      </label>
      <Button size="compact" disabled={!changed || busy || (mode === 'allowlist' && !sites.length)} onClick={() => void apply()}>Save limit</Button>
    </div>
    {mode === 'allowlist' && <label className="block space-y-1">
      <span>Sites, separated by commas</span>
      <TextInput aria-label="Allowed sites" value={text} disabled={busy} placeholder="example.com, *.example.com" onChange={e => setText(e.target.value)} />
    </label>}
    {error && <p role="alert" className="break-words text-[var(--adf-ui-danger)]">{error}</p>}
    <div className="space-y-1 break-words text-[var(--adf-ui-text-muted)]">
      {template ? <p>New agents start with this limit. Existing agents keep theirs.</p> : <>
        {inherited && <p>{NETWORK_LABELS.inherit} · {summarizeNetwork(inherited)}</p>}
        <p>Now · {summarizeNetwork(active)}</p>
        <p>After the runtime restarts · {summarizeNetwork(effectiveNetwork(saved, inherited))}</p>
      </>}
      {next?.mode === 'allowlist' && <p>HTTPS and secure WebSockets on port 443. *.example.com covers its subdomains. Add example.com separately.</p>}
      {next && <p>Commands run in the agent’s private workspace only. Shared MCP, the host and other targets are off.</p>}
      {next && <p>{NETWORK_LIMIT_NOTE}</p>}
    </div>
    {dialog}
  </div>
}
