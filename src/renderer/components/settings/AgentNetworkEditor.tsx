import { useState } from 'react'
import { networkEdit, networkLabel, intersectNetwork, type NetworkRule, type NetworkEdit } from '../../../shared/utils/agent-network'
import { Button, Select, TextInput } from '../ui'
import { useConfirm } from '../common/ConfirmDialog'

export function describeNetwork(rule?: NetworkRule) {
  return rule?.mode === 'allowlist' ? rule.domains.join(', ') : rule ? 'Offline' : 'Runtime defaults'
}

interface Props {
  template?: boolean
  saved?: NetworkRule
  inherited?: NetworkRule
  active?: NetworkRule
  save: (edit: NetworkEdit) => Promise<void>
}

export function AgentNetworkEditor({ template, saved, inherited, active, save }: Props) {
  const [mode, setMode] = useState<NetworkEdit['mode']>(saved?.mode ?? 'inherit')
  const [text, setText] = useState(saved?.mode === 'allowlist' ? saved.domains.join(', ') : '')
  const [busy, setBusy] = useState(false)
  const [dialog, confirm] = useConfirm()
  let edit: NetworkEdit | undefined
  let error = ''
  try { edit = networkEdit(mode, mode === 'allowlist' ? text : '') }
  catch (e) { error = (e as Error).message }
  const draft = edit?.mode === 'inherit' ? undefined : edit
  const next = intersectNetwork(inherited, draft)
  const changed = JSON.stringify(draft) !== JSON.stringify(saved)
  const apply = async (value: NetworkEdit) => {
    // Agent changes are reviewed together with their compute defaults in reviewCompute.
    if (template && saved && JSON.stringify(intersectNetwork(saved, draft)) !== JSON.stringify(draft)
      && !await confirm({ title: 'Change network access?', body: 'This could allow additional destinations. Review the new access before saving.', confirmLabel: 'Save', danger: true })) return
    setBusy(true)
    try { await save(value) } finally { setBusy(false) }
  }
  return <div className="w-full space-y-2 rounded-lg bg-[var(--adf-ui-surface-hover)] p-3 text-xs">
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex items-center gap-2 font-medium">Network access
        <Select aria-label="Network access" value={mode} disabled={busy} onChange={e => setMode(e.target.value as NetworkEdit['mode'])}>
          <option value="inherit">{inherited ? 'Use template' : networkLabel()}</option>
          <option value="offline">Offline</option>
          <option value="allowlist">Allowed sites</option>
        </Select>
      </label>
      <Button size="compact" disabled={!changed || busy || !edit} onClick={() => edit && void apply(edit)}>Save network</Button>
    </div>
    {mode === 'allowlist' && <label className="block space-y-1">
      <span>Exact domains, separated by commas</span>
      <TextInput aria-label="Allowed sites" value={text} disabled={busy} placeholder="example.com, api.example.com" onChange={e => setText(e.target.value)} />
    </label>}
    {error && <p role="alert" className="text-[var(--adf-ui-danger)]">{error}</p>}
    <div className="space-y-1 break-words text-[var(--adf-ui-text-muted)]">
      {template ? <p>New agents inherit these limits. Existing agents keep their own copy.</p> : <>
        {inherited && <p>Template limit · {describeNetwork(inherited)}. Only sites allowed by both rules are available.</p>}
        <p>Active · {describeNetwork(active)}</p>
        {edit && <p>After runtime restart · {describeNetwork(next)}</p>}
      </>}
      {next && <p>Private workspace only. Shared MCP, host, external targets and direct network connections are blocked.</p>}
      {next?.mode === 'allowlist' && <p>Use normal HTTPS URLs in browsers and tools. Include each required site, including download and redirect domains. A workspace-only certificate enables filtering.</p>}
      {!template && changed && <p>Restart the runtime to apply. Changing access selects a separate workspace. The previous disk is retained.</p>}
    </div>
    {dialog}
  </div>
}
