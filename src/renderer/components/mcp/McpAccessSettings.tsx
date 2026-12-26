import { useId, useState } from 'react'
import type { McpAccessRow } from '../../../shared/types/mcp-access.types'
import { accessWaits } from '../../../shared/utils/approval-text'
import { cleanText } from '../../../shared/utils/review-text'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { useSettingsApi } from '../settings/settings-runtime'
import { useConfigureAgent } from '../settings/useConfigureAgent'
import { SegmentedControl, SettingsGroup } from '../ui'
import { AccessActions, AccessDetails, useAccessChange } from './McpAccess'
import { accessGroup, accessLabel, accessStatus, accessUses, agentPlace, sortAccess, type AccessFilter } from './mcp-access-model'
import { useMcpAccess, type McpAccessApi } from './useMcpAccess'

/** Four columns, or two lines of two where the table is narrow. */
const LINE = 'grid grid-cols-[minmax(0,1fr)_10rem] items-center gap-x-2.5 px-4 @min-[560px]:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,8fr)_9.5rem]'

/** One agent and server. The whole line opens its details; only the buttons in it do something else. */
function AccessRow({ row, place, api, onChanged, configure }: { row: McpAccessRow; place?: string; api: McpAccessApi; onChanged: () => void; configure: (filePath: string) => Promise<string | null> }) {
  const compactWeb = useCompactWebLayout()
  const change = useAccessChange(row, api, onChanged)
  const [open, setOpen] = useState(false)
  const details = useId()
  const agent = cleanText(row.agentName)
  const server = cleanText(row.serverName)
  const uses = accessUses(row)
  const tone = accessWaits(row) ? 'text-[var(--adf-ui-warning)]' : ''
  return (
    <div role="rowgroup" data-settings-row={compactWeb || undefined} className="border-t border-[var(--adf-ui-separator)] !px-0 !py-0 text-[12px] text-[var(--adf-ui-text)]">
      <div role="row" className={`${LINE} relative gap-y-1 py-2 hover:bg-[var(--adf-ui-surface-hover)] @min-[560px]:py-1.5`}>
        <div role="cell" className="min-w-0">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={details}
            aria-label={`Details of ${agent}${place ? ` (${place})` : ''}, ${server}`}
            onClick={() => setOpen(!open)}
            className="flex w-full min-w-0 items-baseline gap-1.5 text-left after:absolute after:inset-0"
          >
            <span aria-hidden className="w-2 shrink-0 text-[var(--adf-ui-text-subtle)]">{open ? '▾' : '▸'}</span>
            <span className="min-w-8 truncate font-medium">{agent}</span>
            {place && <span className="min-w-8 truncate text-[11px] text-[var(--adf-ui-text-muted)]">{place}</span>}
          </button>
        </div>
        <div role="cell" className="truncate font-mono">{server}</div>
        <div role="cell" className="flex min-w-0 flex-wrap gap-x-1.5 pl-3.5 @min-[560px]:flex-nowrap @min-[560px]:pl-0">
          <span className={`basis-full whitespace-nowrap @min-[560px]:basis-auto ${tone}`}>{accessLabel(row)}</span>
          <span className="min-w-0 break-words text-[var(--adf-ui-text-muted)] @min-[560px]:truncate">
            {row.hasVariables && <><span className={tone}>agent values</span>{uses && ', '}</>}
            {uses}
          </span>
        </div>
        <div role="cell" className="flex justify-start gap-1.5 @min-[560px]:justify-end [&>button]:relative [&>button]:z-[1]">
          <AccessActions row={row} change={change} onOpen={() => configure(row.filePath)} />
        </div>
      </div>
      {change.error && <p role="alert" className="break-words px-4 pb-2 text-[var(--adf-ui-danger)]">{change.error}</p>}
      <div role="row" id={details} hidden={!open}>
        {open && (
          <div role="cell" aria-colspan={4} className="space-y-1.5 px-4 pb-3 pt-1">
            <p className="break-words">{accessStatus(row)}</p>
            <AccessDetails row={row} />
          </div>
        )}
      </div>
      {change.dialog}
    </div>
  )
}

/** Mounted with the first rows: that decides the filter, and only the owner changes it then. */
function AccessTable({ rows, api, onChanged }: { rows: McpAccessRow[]; api: McpAccessApi; onChanged: () => void }) {
  const compactWeb = useCompactWebLayout()
  const configure = useConfigureAgent()
  const count = (group: AccessFilter): number => rows.filter(r => accessGroup(r) === group).length
  const [filter, setFilter] = useState<AccessFilter>(() => (count('waiting') > 0 ? 'waiting' : 'all'))
  const shown = sortAccess(rows).filter(r => filter === 'all' || accessGroup(r) === filter)
  return (
    <div className="@container">
      <div className={`px-4 pb-3 ${compactWeb ? '[&_[role=radio]]:h-10 [&_[role=radio]]:min-w-11 [&_[role=radio]]:px-1.5' : ''}`}>
        <SegmentedControl<AccessFilter>
          ariaLabel="Show"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All' },
            { value: 'waiting', label: `Waiting (${count('waiting')})` },
            { value: 'allowed', label: `Allowed (${count('allowed')})` },
            { value: 'rejected', label: `Rejected (${count('rejected')})` },
          ]}
        />
      </div>
      <div role="table" aria-label="Agents that use these servers">
        <div role="row" className={`${LINE} !hidden border-t border-[var(--adf-ui-separator)] bg-[var(--adf-ui-surface-hover)] py-1.5 text-[11px] font-semibold text-[var(--adf-ui-text-muted)] @min-[560px]:!grid`}>
          <div role="columnheader" className="pl-3.5">Agent</div>
          <div role="columnheader">Server</div>
          <div role="columnheader">Access</div>
          <div role="columnheader"><span className="sr-only">Actions</span></div>
        </div>
        {shown.map(row => (
          <AccessRow key={JSON.stringify([row.filePath, row.serverName])} row={row} place={agentPlace(row, rows)} api={api} onChanged={onChanged} configure={configure} />
        ))}
      </div>
      {shown.length === 0 && <p className="border-t border-[var(--adf-ui-separator)] px-4 py-3 text-[12px] text-[var(--adf-ui-text-muted)]">{`None ${filter}.`}</p>}
    </div>
  )
}

/** Settings → MCP servers: every agent that uses one of them, with the owner's answer. */
export function McpAccessSettings() {
  const api = useSettingsApi()
  const { rows, unchecked, error, load } = useMcpAccess(api)
  if (!error && rows.length === 0 && unchecked.length === 0) return null
  return (
    <SettingsGroup title="Agents that use these servers" description="Servers that run on this computer or hold something of yours. Each agent needs your approval to use one.">
      {error && <p role="alert" className="break-words px-4 pb-3 text-xs text-[var(--adf-ui-danger)]">{error}</p>}
      {rows.length > 0 && <AccessTable rows={rows} api={api} onChanged={() => { void load() }} />}
      {unchecked.length > 0 && (
        <div className="space-y-1 border-t border-[var(--adf-ui-separator)] px-4 py-3 text-xs text-[var(--adf-ui-text)]">
          <p>These agent files could not be checked:</p>
          {unchecked.map(file => <p key={file.filePath}><span dir="ltr" className="break-all font-mono">{cleanText(file.filePath)}</span> <span className="break-words text-[var(--adf-ui-text-muted)]">{cleanText(file.reason)}</span></p>)}
        </div>
      )}
    </SettingsGroup>
  )
}
