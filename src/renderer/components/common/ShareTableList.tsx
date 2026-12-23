import { useEffect, useState } from 'react'
import { isShareOptional, SHARE_OPTIONAL_TABLES } from '../../../shared/utils/share-tables'

const LABELS: Record<string, { label: string; note?: string }> = {
  adf_loop: { label: 'Chats' },
  adf_audit: { label: 'Archive', note: 'Cleared chats, old messages and deleted files' },
  adf_inbox: { label: 'Inbox' },
  adf_outbox: { label: 'Outbox' },
  adf_tasks: { label: 'Tasks' },
  adf_logs: { label: 'Logs' },
  adf_files: { label: 'Files', note: 'README, memory, skills, lambdas and attachments' },
  adf_timers: { label: 'Timers' },
  adf_peers: { label: 'Peers' },
}

interface Table { name: string; row_count: number }

/** The built-in tables in a fixed order, then the agent's own by name. */
function order(tables: Table[]): Table[] {
  const rank = (name: string) => { const i = (SHARE_OPTIONAL_TABLES as readonly string[]).indexOf(name); return i < 0 ? SHARE_OPTIONAL_TABLES.length : i }
  return tables.filter((t) => isShareOptional(t.name)).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
}

/** What a "With history" copy carries, table by table. Everything is ticked until the user unticks it. */
export function ShareTableList({ filePath, unticked, onChange, disabled }: {
  filePath: string
  unticked: string[]
  onChange: (unticked: string[]) => void
  disabled: boolean
}) {
  const [tables, setTables] = useState<Table[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let current = true
    window.adfApi.listTables(filePath).then(
      (r) => { if (current) { if (r.error) setError(r.error); else setTables(order(r.tables)) } },
      (err: unknown) => { if (current) setError(err instanceof Error ? err.message : String(err)) },
    )
    return () => { current = false }
  }, [filePath])

  if (error) return <p role="alert" className="mt-2 text-[var(--adf-ui-danger)]">Could not list the tables, so the copy has all of them. {error}</p>
  if (!tables) return <p className="mt-2 text-[var(--adf-ui-text-subtle)]">Loading…</p>
  return (
    <div role="group" aria-label="Tables" className="mt-2 grid max-h-56 grid-cols-1 gap-x-3 overflow-y-auto sm:grid-cols-2">
      {tables.map(({ name, row_count }) => {
        const known = LABELS[name]
        const ticked = !unticked.includes(name)
        return (
          <label key={name} className="flex cursor-pointer items-center gap-2 rounded-[var(--adf-ui-control-radius)] px-2 py-1.5 hover:bg-[var(--adf-ui-surface-hover)]">
            <input
              type="checkbox"
              checked={ticked}
              disabled={disabled}
              onChange={() => onChange(ticked ? [...unticked, name] : unticked.filter((n) => n !== name))}
              className="rounded accent-[var(--adf-ui-accent)]"
            />
            <span className="min-w-0 flex-1 text-[var(--adf-ui-text)]">
              <span className={known ? '' : 'break-all font-mono text-[11px]'}>{known?.label ?? name}</span>
              {known?.note && <span className="block text-[11px] text-[var(--adf-ui-text-subtle)]">{known.note}</span>}
            </span>
            <span className="tabular-nums text-[var(--adf-ui-text-subtle)]">{row_count}</span>
          </label>
        )
      })}
    </div>
  )
}
