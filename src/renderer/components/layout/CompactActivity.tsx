import { lazy, Suspense, useState } from 'react'
import { CompactOverlay } from './CompactOverlay'

const LogsPanel = lazy(() => import('../logs/LogsPanel').then(m => ({ default: m.LogsPanel })))
const TasksPanel = lazy(() => import('../tasks/TasksPanel').then(m => ({ default: m.TasksPanel })))

/** Keep Overview in place, but only load and poll the active panel. */
export function CompactActivity() {
  const [view, setView] = useState<'Logs' | 'Tasks' | null>(null)
  return (
    <div className="phone-activity-links">
      <button type="button" aria-label="Logs" aria-haspopup="dialog" onClick={() => setView('Logs')}>
        <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m4 5 6 6-6 6m9 2h7" />
        </svg>
        Logs
      </button>
      <button type="button" aria-label="Tasks" aria-haspopup="dialog" onClick={() => setView('Tasks')}>
        <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m3 6 2 2 4-4m3 3h9M3 16l2 2 4-4m3 3h9" />
        </svg>
        Tasks
      </button>
      {view && <CompactOverlay open title={view} onClose={() => setView(null)}>
        <div className="phone-activity">
          <Suspense fallback={<p role="status" className="p-4">Loading…</p>}>
            {view === 'Logs' ? <LogsPanel /> : <TasksPanel />}
          </Suspense>
        </div>
      </CompactOverlay>}
    </div>
  )
}
