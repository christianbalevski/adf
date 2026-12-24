import { useState } from 'react'
import type { ComputePolicy } from '../../../shared/types/compute.types'
import { guestNetwork } from '../../../shared/utils/compute-inventory'
import { POOL_LIMITS, validatePolicy } from '../../../shared/utils/compute-policy'
import { Button, Select, SettingsGroup, SettingsRow, TextInput } from '../ui'
import { useSettingsSave } from './settings-save'
import { useConfirm } from '../common/ConfirmDialog'

const poolFields = {
  maxStarts: 'Concurrent starts', maxRunning: 'Running limit · 0 for unlimited',
  idleMinutes: 'Idle minutes · 0 to keep running', warm: 'Warm spares · single use',
}

export function ComputeDefaults({ active, advanced, saved, onSaved }: {
  active?: ComputePolicy
  advanced: boolean
  saved: ComputePolicy
  /** The saved keys. The runtime merges them into its stored policy. */
  onSaved: (patch: Partial<ComputePolicy>) => void | Promise<void>
}) {
  const { commit } = useSettingsSave()
  // Only the edits. Another client may change the other keys while this page is open.
  const [edits, setEdits] = useState<Partial<ComputePolicy>>({})
  const draft = { ...saved, ...edits }
  const [busy, setBusy] = useState(false)
  const [dialog, confirm] = useConfirm()
  const change = (patch: Partial<ComputePolicy>) => setEdits(old => ({ ...old, ...patch }))
  const issue = validatePolicy(draft)
  const patch = Object.fromEntries(Object.entries(edits).filter(([key, value]) =>
    JSON.stringify(value) !== JSON.stringify(saved[key as keyof ComputePolicy]))) as Partial<ComputePolicy>
  const changed = Object.keys(patch).length > 0
  const apply = async () => {
    if (issue) return
    if (patch.vmNetwork === 'public' &&
      !await confirm({ title: 'Public network', body: 'VM guests can contact public internet addresses. This affects all managed VMs on this runtime.', confirmLabel: 'Allow', danger: true })) return
    setBusy(true)
    try {
      if (await commit({ compute: { policy: patch } })) {
        await onSaved(patch)
        setEdits({})
      }
    } finally { setBusy(false) }
  }
  return <SettingsGroup title="Workspace defaults" description="Shared MCP servers stay on adf-mcp. Agents can use a private workspace for isolated installations and commands.">
    <SettingsRow label="Workspace">
      <Select aria-label="Default workspace" value={draft.workspace} onChange={e => change({ workspace: e.target.value as ComputePolicy['workspace'] })}>
        <option value="shared">Shared Podman</option><option value="private">Private per agent</option>
      </Select>
    </SettingsRow>
    <SettingsRow separator label="Private workspace">
      <Select aria-label="Private workspace backend" value={draft.backend} onChange={e => change({ backend: e.target.value as ComputePolicy['backend'] })}>
        <option value="podman">Podman container</option><option value="vm">Virtual machine</option>
      </Select>
    </SettingsRow>
    {(advanced || draft.backend === 'vm' || draft.vmAgents.length > 0) && <>
      <SettingsRow separator label="VM monitor">
        <Select aria-label="VM monitor" value={draft.vmMonitor} onChange={e => change({ vmMonitor: e.target.value as ComputePolicy['vmMonitor'] })}>
          <option value="firecracker">Firecracker · KVM</option><option value="jailer">Firecracker with jailer · KVM</option><option value="qemu">QEMU · KVM or emulation</option>
        </Select>
      </SettingsRow>
      <SettingsRow label="Supervisor image">
        <TextInput aria-label="VM image ID" className="font-mono" placeholder="64-character local image ID" value={draft.vmImage} onChange={e => change({ vmImage: e.target.value.trim() })} />
      </SettingsRow>
      <p className="px-4 py-2 text-xs text-[var(--adf-ui-text-muted)]">VMs use a separate disk on the Linux Podman engine. Build the matching supervisor first. Export important files before rebuilding.</p>
    </>}
    <SettingsRow separator label="Network access" description="Shared and private Podman containers allow outbound traffic through the bridge. ADF tries to block new inbound connections from sibling containers." />
    <SettingsRow label="Guest network" description={<>All managed VMs on this runtime. {guestNetwork(draft.vmNetwork).description}</>}
      help={<>Active policy · {guestNetwork(active?.vmNetwork).label}. Changing the network requires a restart and rebuilding affected VMs. Back up their files first. Other command targets and shared MCP keep their own access.</>}>
        <Select aria-label="Guest network" value={draft.vmNetwork} onChange={e => change({ vmNetwork: e.target.value as ComputePolicy['vmNetwork'] })}>
          <option value="none">Offline</option><option value="public">Public internet</option>
        </Select>
    </SettingsRow>
    {advanced && <>
      {(['vmAgents', 'containerAgents'] as const).map(key => <SettingsRow key={key} separator label={key === 'vmAgents' ? 'Always VM' : 'Always Podman'}>
        <TextInput aria-label={key === 'vmAgents' ? 'Agents that always use a VM' : 'Agents that always use Podman'} placeholder="Agent IDs, comma separated" value={draft[key].join(',')} onChange={e => change({ [key]: e.target.value ? e.target.value.split(',').map(s => s.trim()) : [] })} />
      </SettingsRow>)}
      {(Object.keys(POOL_LIMITS) as Array<keyof typeof POOL_LIMITS>).map(key => <SettingsRow key={key} separator label={poolFields[key]}>
        <input type="number" className="field-input !w-24" aria-label={poolFields[key]} min={POOL_LIMITS[key][0]} max={POOL_LIMITS[key][1]} value={draft[key]} onChange={e => change({ [key]: Number(e.target.value) })} />
      </SettingsRow>)}
    </>}
    <div className="flex items-center justify-between gap-3 px-4 pb-3 text-xs text-[var(--adf-ui-text-muted)]">
      <span>{issue || (active && JSON.stringify(active) !== JSON.stringify(saved)
        ? 'Active settings differ. Restart the runtime and check environment overrides.'
        : 'Changes apply after restarting this runtime. Explicit agent assignments stay in place.')}</span>
      <Button size="compact" loading={busy} disabled={!changed || !!issue} onClick={apply}>Save defaults</Button>
    </div>
    {dialog}
  </SettingsGroup>
}
