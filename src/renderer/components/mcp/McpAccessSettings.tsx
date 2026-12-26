import { useId, useRef, useState } from 'react'
import type { McpAccessRow } from '../../../shared/types/mcp-access.types'
import { accessWaits } from '../../../shared/utils/approval-text'
import { cleanText } from '../../../shared/utils/review-text'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { UncheckedAgentFiles } from '../common/UncheckedAgentFiles'
import { useSettingsApi } from '../settings/settings-runtime'
import { useConfigureAgent } from '../settings/useConfigureAgent'
import { SegmentedControl, SettingsGroup } from '../ui'
import { AccessActions, AccessDetails, useAccessChange } from './McpAccess'
import { accessGroup, accessLabel, accessStatus, accessUses, agentLabel, agentName, agentPlace, sortAccess, type AccessFilter } from './mcp-access-model'
import { ANSWER_PAUSE_MS, useMcpAccess, type McpAccessApi } from './useMcpAccess'

/** Four columns, or two lines of two where the table is narrow. */
const LINE = 'grid grid-cols-[minmax(0,1fr)_10rem] items-center gap-x-2.5 px-4 @min-[560px]:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,8fr)_9.5rem]'

/** Whole on two lines where the table is narrow, else cut off: the title of the line has it. */
const NAME = 'min-w-8 @max-[560px]:line-clamp-2 @max-[560px]:[overflow-wrap:anywhere] @min-[560px]:truncate'

interface RowProps {
  row: McpAccessRow
  place?: string
  api: McpAccessApi
  reload: () => Promise<void>
  focus: () => void
  ignore: () => boolean
  onOpen: () => Promise<string | null>
  toggleRef: (button: HTMLButtonElement | null) => void
}

/** One agent and server. The whole line opens its details; only the buttons in it do something else. */
function AccessRow({ row, place, api, reload, focus, ignore, onOpen, toggleRef }: RowProps) {
  const compactWeb = useCompactWebLayout()
  const change = useAccessChange(row, api, { reload, focus, ignore })
  const [open, setOpen] = useState(false)
  const details = useId()
  const server = cleanText(row.serverName)
  const names = `${agentLabel(row, place)}, ${server}`
  const uses = accessUses(row)
  const tone = accessWaits(row) ? 'text-[var(--adf-ui-warning)]' : ''
  return (
    <div ref={change.box} role="rowgroup" data-settings-row={compactWeb || undefined} className="border-t border-[var(--adf-ui-separator)] !px-0 !py-0 text-[12px] text-[var(--adf-ui-text)]">
      <div role="row" className={`${LINE} relative gap-y-1 py-2 hover:bg-[var(--adf-ui-surface-hover)] @min-[560px]:py-1.5`}>
        <div role="cell" className="min-w-0">
          <button
            ref={toggleRef}
            type="button"
            aria-expanded={open}
            aria-controls={details}
            aria-label={`Details of ${names}`}
            title={names}
            onClick={() => setOpen(!open)}
            className="flex w-full min-w-0 items-baseline gap-1.5 text-left after:absolute after:inset-0"
          >
            <span aria-hidden className="w-2 shrink-0 text-[var(--adf-ui-text-subtle)]">{open ? '▾' : '▸'}</span>
            <span className={`${NAME} font-medium`}>{agentName(row)}</span>
            {place && <span className={`${NAME} text-[11px] text-[var(--adf-ui-text-muted)]`}>{place}</span>}
          </button>
        </div>
        <div role="cell" className={`${NAME} font-mono`}>{server}</div>
        <div role="cell" className="flex min-w-0 flex-wrap gap-x-1.5 pl-3.5 @min-[560px]:flex-nowrap @min-[560px]:pl-0">
          <span className={`basis-full whitespace-nowrap @min-[560px]:basis-auto ${tone}`}>{accessLabel(row)}</span>
          <span className="min-w-0 break-words text-[var(--adf-ui-text-muted)] @min-[560px]:truncate">
            {row.hasVariables && <><span className={tone}>agent values</span>{uses && ', '}</>}
            {uses}
          </span>
        </div>
        <div role="cell" className="flex @min-[560px]:justify-end">
          {/* Over the button of the line, with the gap: a press that just misses must not open the details. */}
          <div className="relative z-[1] flex gap-1.5"><AccessActions row={row} place={place} change={change} onOpen={onOpen} /></div>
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

const keyOf = (row: McpAccessRow): string => JSON.stringify([row.filePath, row.serverName])

/** When the lines last changed their place or their buttons, other than by the filter. */
function useMovedAt(shown: McpAccessRow[], filter: AccessFilter): number {
  const order = JSON.stringify(shown.map(r => [keyOf(r), r.state, r.revision === null]))
  const [last, setLast] = useState({ order, filter, movedAt: 0 })
  if (last.order !== order || last.filter !== filter) setLast({ order, filter, movedAt: last.filter === filter ? Date.now() : 0 })
  return last.movedAt
}

function AccessTable({ rows, filter, setFilter, api, reload }: { rows: McpAccessRow[]; filter: AccessFilter; setFilter: (filter: AccessFilter) => void; api: McpAccessApi; reload: () => Promise<void> }) {
  const compactWeb = useCompactWebLayout()
  const configure = useConfigureAgent()
  const filters = useRef<HTMLDivElement>(null)
  const toggles = useRef(new Map<string, HTMLButtonElement>())
  const count = (group: AccessFilter): number => rows.filter(r => accessGroup(r) === group).length
  const shown = sortAccess(rows).filter(r => filter === 'all' || accessGroup(r) === filter)
  const movedAt = useMovedAt(shown, filter)
  /** After an answer: its own line where it stays, else the next one, else the filter. */
  const focusAfter = (index: number): void => {
    const next = filter === 'all' ? shown[index] : shown[index + 1] ?? shown[index - 1]
    const target = (next && toggles.current.get(keyOf(next))) ?? filters.current?.querySelector<HTMLElement>('[aria-checked=true]')
    target?.focus({ preventScroll: true })
  }
  return (
    <div className="@container">
      <div ref={filters} className={`px-4 pb-3 ${compactWeb ? '[&_[role=radio]]:h-10 [&_[role=radio]]:min-w-11 [&_[role=radio]]:px-1.5' : ''}`}>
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
        {shown.map((row, index) => (
          <AccessRow
            key={keyOf(row)}
            row={row}
            place={agentPlace(row, rows)}
            api={api}
            reload={reload}
            focus={() => focusAfter(index)}
            ignore={() => Date.now() - movedAt < ANSWER_PAUSE_MS}
            onOpen={() => configure(row.filePath, 'MCP Servers')}
            toggleRef={(button) => { if (button) toggles.current.set(keyOf(row), button); else toggles.current.delete(keyOf(row)) }}
          />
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
  const [chosen, setFilter] = useState<AccessFilter | null>(null)
  const filter = chosen ?? (rows.some(accessWaits) ? 'waiting' : 'all')
  // The first rows decide it. From then on only the owner changes it.
  if (chosen === null && rows.length > 0) setFilter(filter)
  if (!error && rows.length === 0 && unchecked.length === 0) return null
  return (
    <SettingsGroup title="Agents that use these servers" description="Servers that run on the host or hold something of yours. Each agent needs your approval to use one.">
      {error && <p role="alert" className="break-words px-4 pb-3 text-xs text-[var(--adf-ui-danger)]">{error}</p>}
      {rows.length > 0 && <AccessTable rows={rows} filter={filter} setFilter={setFilter} api={api} reload={load} />}
      <UncheckedAgentFiles files={unchecked} className="border-t border-[var(--adf-ui-separator)] px-4 py-3" />
    </SettingsGroup>
  )
}
