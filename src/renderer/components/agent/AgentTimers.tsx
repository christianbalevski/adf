import { useState, useEffect, useCallback, useRef } from 'react'
import { useDraft } from '../../hooks/useDraft'
import { stableJson } from '../../utils/edit-conflict'
import { agentIsSettled } from '../../utils/agent-view'
import { Dialog } from '../common/Dialog'
import { usePollWhenVisible } from '../../hooks/usePollWhenVisible'
import { useAgentStore } from '../../stores/agent.store'
import { loopColor } from '../../utils/loop-color'
import { DocsLink } from '../common/DocsLink'
import { DOCS } from '../../../shared/constants/docs-links'
import type { TimerSchedule } from '../../../shared/types/adf-v02.types'
import { timersBlocked } from './config-panel-model'
import { TimersBlockedNotice } from './config-panel-parts'
import { openConfigSection } from '../../utils/open-config-section'
import { openApi } from '../../utils/runtime-api'
import { timerCountdown } from './overview/agent-overview-model'
import { useGateFacts, useTimerContext } from '../../hooks/useTimerContext'

interface Timer {
  id: number
  schedule: TimerSchedule
  next_wake_at: number
  payload?: string
  scope: string[]
  lambda?: string
  warm?: boolean
  run_count: number
  created_at: number
  last_fired_at?: number
  locked?: boolean
  expired?: boolean
  /** Which loop this timer wakes (`adf_timers.loop`). Absent = the host loop. */
  loop?: string
}

/**
 * Target-loop chip on an existing timer row. Carries the target loop's identity
 * colour, so a timer list reads as "these two wake the same loop" instead of
 * one undifferentiated teal.
 */
function LoopBadge({ loop }: { loop?: string }) {
  const name = loop || 'main'
  const isMain = name === 'main'
  return (
    <span
      title={isMain ? 'Wakes the host loop' : `Wakes the "${name}" inner loop`}
      className={`inline-block px-1.5 py-0.5 text-[10px] rounded ${loopColor(name).badge}`}
    >
      loop: {name}
    </span>
  )
}

function formatRelative(ms: number): string {
  const now = Date.now()
  const diff = ms - now
  if (diff <= 0) return 'overdue'
  const seconds = Math.floor(diff / 1000)
  if (seconds < 60) return `in ${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `in ${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `in ${hours}h ${minutes % 60}m`
  const days = Math.floor(hours / 24)
  return `in ${days}d ${hours % 24}h`
}

function Countdown({ text }: { text: string | null }) {
  return text ? <div className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-0.5">{text}</div> : null
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(0)}s`
  if (ms < 3600000) return `${(ms / 60000).toFixed(0)}m`
  if (ms < 86400000) return `${(ms / 3600000).toFixed(1)}h`
  return `${(ms / 86400000).toFixed(1)}d`
}

function ScheduleBadge({ schedule }: { schedule: TimerSchedule }) {
  switch (schedule.mode) {
    case 'once':
      return (
        <span className="inline-block px-1.5 py-0.5 text-[10px] bg-neutral-100 dark:bg-neutral-700 text-neutral-500 dark:text-neutral-400 rounded">
          once
        </span>
      )
    case 'interval':
      return (
        <span className="inline-block px-1.5 py-0.5 text-[10px] bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-400 rounded">
          every {formatDuration(schedule.every_ms)}
        </span>
      )
    case 'cron':
      return (
        <span className="inline-block px-1.5 py-0.5 text-[10px] bg-purple-100 dark:bg-purple-900/40 text-purple-600 dark:text-purple-400 rounded font-mono">
          {schedule.cron}
        </span>
      )
  }
}

// =============================================================================
// Shared input/label classes
// =============================================================================

const inputClass =
  'w-full px-2 py-1.5 text-sm border border-neutral-300 dark:border-neutral-600 rounded-lg ' +
  'bg-white dark:bg-neutral-700 text-neutral-900 dark:text-neutral-100 ' +
  'focus:outline-none focus:ring-2 focus:ring-blue-500'

const labelClass = 'block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1'

// =============================================================================
// Interval helpers — let user pick a number + unit instead of raw ms
// =============================================================================

type IntervalUnit = 'seconds' | 'minutes' | 'hours' | 'days'

function unitToMs(value: number, unit: IntervalUnit): number {
  switch (unit) {
    case 'seconds': return value * 1000
    case 'minutes': return value * 60_000
    case 'hours':   return value * 3_600_000
    case 'days':    return value * 86_400_000
  }
}

// =============================================================================
// Reverse-map helpers for edit mode
// =============================================================================

function msToUnit(ms: number): { value: number; unit: IntervalUnit } {
  if (ms % 86_400_000 === 0) return { value: ms / 86_400_000, unit: 'days' }
  if (ms % 3_600_000 === 0) return { value: ms / 3_600_000, unit: 'hours' }
  if (ms % 60_000 === 0) return { value: ms / 60_000, unit: 'minutes' }
  return { value: ms / 1000, unit: 'seconds' }
}

function toDatetimeLocal(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// =============================================================================
// TimerDialog (create + edit)
// =============================================================================

type ScheduleMode = 'once_delay' | 'once_at' | 'interval' | 'cron'

interface TimerForm {
  mode: ScheduleMode
  delayValue: string
  delayUnit: IntervalUnit
  atDatetime: string
  intervalValue: string
  intervalUnit: IntervalUnit
  maxRuns: string
  endAt: string
  cron: string
  cronMaxRuns: string
  cronEndAt: string
  scope: 'system' | 'agent'
  lambda: string
  warm: boolean
  payload: string
  loop: string
}

const NEW_TIMER: TimerForm = {
  mode: 'once_delay', delayValue: '5', delayUnit: 'minutes', atDatetime: '',
  intervalValue: '1', intervalUnit: 'hours', maxRuns: '', endAt: '',
  cron: '0 9 * * 1-5', cronMaxRuns: '', cronEndAt: '',
  scope: 'agent', lambda: '', warm: false, payload: '', loop: 'main',
}

/** What the dialog opens with: a new timer, or the one being edited. */
function timerForm(timer?: Timer): TimerForm {
  if (!timer) return NEW_TIMER
  const s = timer.schedule
  const maxRuns = s.mode !== 'once' && s.max_runs ? String(s.max_runs) : ''
  const endAt = s.mode !== 'once' && s.end_at ? toDatetimeLocal(s.end_at) : ''
  const every = s.mode === 'interval' ? msToUnit(s.every_ms) : null
  return {
    ...NEW_TIMER,
    ...(s.mode === 'once' ? { mode: 'once_at' as const, atDatetime: toDatetimeLocal(s.at) } : {}),
    ...(every ? { mode: 'interval' as const, intervalValue: String(every.value), intervalUnit: every.unit, maxRuns, endAt } : {}),
    ...(s.mode === 'cron' ? { mode: 'cron' as const, cron: s.cron, cronMaxRuns: maxRuns, cronEndAt: endAt } : {}),
    scope: timer.scope[0] === 'agent' ? 'agent' : 'system',
    lambda: timer.lambda ?? '',
    warm: timer.warm ?? false,
    payload: timer.payload ?? '',
    loop: timer.loop ?? 'main',
  }
}

function TimerDialog({ open, onClose, onSaved, editTimer }: {
  open: boolean
  onClose: () => void
  onSaved: () => void
  editTimer?: Timer
}) {
  const isEdit = !!editTimer

  // Schedule mode
  const [mode, setMode] = useState<ScheduleMode>('once_delay')

  // once_delay
  const [delayValue, setDelayValue] = useState('5')
  const [delayUnit, setDelayUnit] = useState<IntervalUnit>('minutes')

  // once_at
  const [atDatetime, setAtDatetime] = useState('')

  // interval
  const [intervalValue, setIntervalValue] = useState('1')
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>('hours')
  const [maxRuns, setMaxRuns] = useState('')
  const [endAt, setEndAt] = useState('')

  // cron
  const [cron, setCron] = useState('0 9 * * 1-5')
  const [cronMaxRuns, setCronMaxRuns] = useState('')
  const [cronEndAt, setCronEndAt] = useState('')

  // scope
  const [scope, setScope] = useState<'system' | 'agent'>('agent')

  // lambda, warm & payload
  const [lambda, setLambda] = useState('')
  const [warm, setWarm] = useState(false)
  const [payload, setPayload] = useState('')

  // target loop — create-only (the update path does not rewrite the stamp)
  const [loop, setLoop] = useState('main')
  const sideLoops = useAgentStore((s) => s.config?.loops) ?? []

  // submission state
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const fill = useCallback((form: TimerForm) => {
    setMode(form.mode)
    setDelayValue(form.delayValue)
    setDelayUnit(form.delayUnit)
    setAtDatetime(form.atDatetime)
    setIntervalValue(form.intervalValue)
    setIntervalUnit(form.intervalUnit)
    setMaxRuns(form.maxRuns)
    setEndAt(form.endAt)
    setCron(form.cron)
    setCronMaxRuns(form.cronMaxRuns)
    setCronEndAt(form.cronEndAt)
    setScope(form.scope)
    setLambda(form.lambda)
    setWarm(form.warm)
    setPayload(form.payload)
    setLoop(form.loop)
    setError('')
  }, [])
  const resetForm = useCallback(() => fill(NEW_TIMER), [fill])

  // Populate form when editing
  useEffect(() => {
    if (open) fill(timerForm(editTimer))
  }, [open, editTimer, fill])

  // Unsaved once a value differs from what the dialog opened with.
  const form: TimerForm = { mode, delayValue, delayUnit, atDatetime, intervalValue, intervalUnit, maxRuns, endAt, cron, cronMaxRuns, cronEndAt, scope, lambda, warm, payload, loop }
  useDraft(open && stableJson(form) !== stableJson(timerForm(editTimer)) ? 'timer' : null)

  const handleClose = () => {
    resetForm()
    onClose()
  }

  const handleSubmit = async () => {
    setError('')
    if (!agentIsSettled('Timer')) return

    setSaving(true)
    try {
      const base = {
        scope: [scope],
        lambda: lambda.trim() || undefined,
        warm: (scope === 'system' && lambda.trim() && warm) ? true : undefined,
        payload: payload.trim() || undefined,
        // Create-only, and agent-scope only: a system-scope timer runs its
        // lambda under the agent's authority and wakes no cognition stream, so
        // it carries no loop stamp. The update path leaves the stamp untouched.
        ...(isEdit || scope === 'system' || loop === 'main' ? {} : { loop })
      }

      let modeArgs: Record<string, unknown>

      switch (mode) {
        case 'once_delay': {
          const v = parseFloat(delayValue)
          if (!v || v <= 0) { setError('Delay must be a positive number'); return }
          modeArgs = { mode: 'once_delay', delay_ms: unitToMs(v, delayUnit) }
          break
        }
        case 'once_at': {
          if (!atDatetime) { setError('Select a date and time'); return }
          const ts = new Date(atDatetime).getTime()
          if (ts <= Date.now()) { setError('Timestamp must be in the future'); return }
          modeArgs = { mode: 'once_at', at: ts }
          break
        }
        case 'interval': {
          const v = parseFloat(intervalValue)
          if (!v || v <= 0) { setError('Interval must be a positive number'); return }
          modeArgs = {
            mode: 'interval',
            every_ms: unitToMs(v, intervalUnit),
            ...(maxRuns ? { max_runs: parseInt(maxRuns) } : {}),
            ...(endAt ? { end_at: new Date(endAt).getTime() } : {})
          }
          break
        }
        case 'cron': {
          if (!cron.trim()) { setError('Cron expression required'); return }
          modeArgs = {
            mode: 'cron',
            cron: cron.trim(),
            ...(cronMaxRuns ? { max_runs: parseInt(cronMaxRuns) } : {}),
            ...(cronEndAt ? { end_at: new Date(cronEndAt).getTime() } : {})
          }
          break
        }
      }

      const args = { ...base, ...modeArgs } as Parameters<NonNullable<typeof window.adfApi>['addTimer']>[0]

      let result: { success: boolean; error?: string } | undefined
      if (isEdit) {
        result = await openApi()?.updateTimer({ ...args, id: editTimer!.id })
      } else {
        result = await openApi()?.addTimer(args)
      }

      if (result?.success) {
        resetForm()
        onSaved()
        onClose()
      } else {
        setError(result?.error ?? (isEdit ? 'Failed to update timer' : 'Failed to create timer'))
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog wide={scope === 'agent'} lightDismiss={false} open={open} onClose={handleClose} title={isEdit ? 'Edit Timer' : 'Add Timer'}>
      <div className="space-y-4">
        {/* Schedule mode */}
        <div>
          <label className={labelClass}>Schedule</label>
          <div className="grid grid-cols-4 gap-1">
            {([
              ['once_delay', 'Delay'],
              ['once_at', 'At time'],
              ['interval', 'Interval'],
              ['cron', 'Cron']
            ] as const).map(([value, label]) => (
              <button
                key={value}
                onClick={() => setMode(value)}
                className={`px-2 py-1.5 text-xs rounded-lg border transition-colors ${
                  mode === value
                    ? 'bg-[var(--adf-ui-accent-subtle)] text-[var(--adf-ui-text)] border-[var(--adf-ui-border)]'
                    : 'bg-white dark:bg-neutral-700 text-neutral-700 dark:text-neutral-300 border-neutral-300 dark:border-neutral-600 hover:bg-neutral-50 dark:hover:bg-neutral-600'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Mode-specific fields */}
        {mode === 'once_delay' && (
          <div>
            <label className={labelClass}>Fire after</label>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min="1"
                value={delayValue}
                onChange={(e) => setDelayValue(e.target.value)}
                className={inputClass}
              />
              <select
                value={delayUnit}
                onChange={(e) => setDelayUnit(e.target.value as IntervalUnit)}
                className={inputClass}
              >
                <option value="seconds">seconds</option>
                <option value="minutes">minutes</option>
                <option value="hours">hours</option>
                <option value="days">days</option>
              </select>
            </div>
          </div>
        )}

        {mode === 'once_at' && (
          <div>
            <label className={labelClass}>Fire at</label>
            <input
              type="datetime-local"
              value={atDatetime}
              onChange={(e) => setAtDatetime(e.target.value)}
              className={inputClass}
            />
          </div>
        )}

        {mode === 'interval' && (
          <>
            <div>
              <label className={labelClass}>Every</label>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  min="1"
                  value={intervalValue}
                  onChange={(e) => setIntervalValue(e.target.value)}
                  className={inputClass}
                />
                <select
                  value={intervalUnit}
                  onChange={(e) => setIntervalUnit(e.target.value as IntervalUnit)}
                  className={inputClass}
                >
                  <option value="seconds">seconds</option>
                  <option value="minutes">minutes</option>
                  <option value="hours">hours</option>
                  <option value="days">days</option>
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelClass}>Max runs</label>
                <input
                  type="number"
                  min="1"
                  placeholder="Unlimited"
                  value={maxRuns}
                  onChange={(e) => setMaxRuns(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>End at</label>
                <input
                  type="datetime-local"
                  value={endAt}
                  onChange={(e) => setEndAt(e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>
          </>
        )}

        {mode === 'cron' && (
          <>
            <div>
              <label className={labelClass}>Cron expression</label>
              <input
                type="text"
                placeholder="0 9 * * 1-5"
                value={cron}
                onChange={(e) => setCron(e.target.value)}
                className={inputClass + ' font-mono'}
              />
              <p className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1">
                min hour dom month dow
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelClass}>Max runs</label>
                <input
                  type="number"
                  min="1"
                  placeholder="Unlimited"
                  value={cronMaxRuns}
                  onChange={(e) => setCronMaxRuns(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>End at</label>
                <input
                  type="datetime-local"
                  value={cronEndAt}
                  onChange={(e) => setCronEndAt(e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>
          </>
        )}

        {/* Scope */}
        <div>
          <label className={labelClass}>Scope</label>
          <div className="grid grid-cols-2 gap-1">
            {(['system', 'agent'] as const).map((value) => (
              <button
                key={value}
                onClick={() => { setScope(value); if (value === 'system') setLoop('main') }}
                className={`px-2 py-1.5 text-xs rounded-lg border transition-colors capitalize ${
                  scope === value
                    ? 'bg-[var(--adf-ui-accent-subtle)] text-[var(--adf-ui-text)] border-[var(--adf-ui-border)]'
                    : 'bg-white dark:bg-neutral-700 text-neutral-700 dark:text-neutral-300 border-neutral-300 dark:border-neutral-600 hover:bg-neutral-50 dark:hover:bg-neutral-600'
                }`}
              >
                {value}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1">
            System executes a lambda. Agent wakes the LLM loop.
          </p>
        </div>

        {/* Target loop — agent scope only (system runs a lambda, wakes no loop)
            and only once the agent declares inner loops. */}
        {scope === 'agent' && sideLoops.length > 0 && (
          <div>
            <label className={labelClass}>Loop</label>
            <select
              value={loop}
              onChange={(e) => setLoop(e.target.value)}
              className={inputClass}
              disabled={isEdit}
            >
              <option value="main">main</option>
              {sideLoops.map((l) => (
                <option key={l.name} value={l.name}>
                  {l.name}{l.enabled === false ? ' (disabled)' : ''}
                </option>
              ))}
              {isEdit && loop !== 'main' && !sideLoops.some((l) => l.name === loop) && (
                <option value={loop}>{loop} (not declared)</option>
              )}
            </select>
            <p className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1">
              {isEdit
                ? 'A timer’s target loop is fixed at creation.'
                : 'The loop this timer wakes.'}
            </p>
          </div>
        )}

        {/* Lambda (only relevant if system scope is selected) */}
        {scope === 'system' && (
          <div>
            <label className={labelClass}>Lambda</label>
            <input
              type="text"
              placeholder="path/file.ts:functionName"
              value={lambda}
              onChange={(e) => setLambda(e.target.value)}
              className={inputClass + ' font-mono text-xs'}
            />
            <p className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1">
              System scope handler. File path and exported function in adf_files.
            </p>
            <label className="flex items-center gap-1.5 text-sm text-neutral-700 dark:text-neutral-300 cursor-pointer mt-2">
              <input
                type="checkbox"
                checked={warm}
                onChange={(e) => setWarm(e.target.checked)}
                className="rounded border-neutral-300 dark:border-neutral-600"
              />
              <span className="text-xs">Keep sandbox warm between invocations</span>
            </label>
          </div>
        )}

        {/* Payload */}
        <div>
          <label htmlFor="timer-payload" className={labelClass}>Payload</label>
          <textarea
            id="timer-payload"
            rows={scope === 'agent' ? 6 : 2}
            placeholder={scope === 'agent' ? 'Instructions for the agent when this timer fires' : 'Optional data passed to handler'}
            value={payload}
            onChange={(e) => setPayload(e.target.value)}
            className={inputClass + ' resize-y'}
          />
        </div>

        {/* Error */}
        {error && (
          <p className="text-xs text-red-500">{error}</p>
        )}

        {/* Actions */}
        <div className="flex justify-end gap-2 pt-1">
          <button
            onClick={handleClose}
            className="px-3 py-1.5 text-xs text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-700 rounded-lg"
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={saving}
            className="px-3 py-1.5 text-xs bg-[var(--adf-ui-accent)] text-[var(--adf-ui-on-accent)] hover:bg-[var(--adf-ui-accent-hover)] rounded-lg disabled:opacity-50"
          >
            {saving ? (isEdit ? 'Saving...' : 'Creating...') : (isEdit ? 'Save' : 'Create Timer')}
          </button>
        </div>
      </div>
    </Dialog>
  )
}

// =============================================================================
// AgentTimers
// =============================================================================

export function AgentTimers() {
  const [timers, setTimers] = useState<Timer[]>([])
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingTimer, setEditingTimer] = useState<Timer | undefined>()
  const [showExpired, setShowExpired] = useState(false)
  // The on_timer trigger gates every timer (trigger-evaluator): off, none fire.
  const blocked = useAgentStore((s) => timersBlocked(s.config))
  const gate = useGateFacts()
  const timerCtx = useTimerContext()

  const rootRef = useRef<HTMLDivElement>(null)

  const fetchTimers = useCallback(() => {
    openApi()?.getTimers().then((result) => {
      setTimers(result?.timers ?? [])
    })
  }, [])

  // Gated on visibility: the panel stays mounted behind other dock tabs and in
  // a backgrounded window, where a 5s IPC round-trip buys nothing.
  usePollWhenVisible(fetchTimers, 5000, { ref: rootRef })

  const openTimer = (timer: Timer) => {
    if (timer.locked) return
    setEditingTimer(timer)
    setDialogOpen(true)
  }

  const handleDelete = async (id: number) => {
    if (!window.confirm('Delete this timer? It will not fire again.')) return
    await openApi()?.deleteTimer(id)
    fetchTimers()
  }

  const handleToggleLock = async (timer: Timer) => {
    const s = timer.schedule
    let mode: 'once_at' | 'interval' | 'cron'
    if (s.mode === 'once') mode = 'once_at'
    else if (s.mode === 'interval') mode = 'interval'
    else mode = 'cron'

    await openApi()?.updateTimer({
      id: timer.id,
      mode,
      ...(s.mode === 'once' ? { at: s.at } : {}),
      ...(s.mode === 'interval' ? { every_ms: s.every_ms, start_at: s.start_at, end_at: s.end_at, max_runs: s.max_runs } : {}),
      ...(s.mode === 'cron' ? { cron: s.cron, end_at: s.end_at, max_runs: s.max_runs } : {}),
      scope: timer.scope,
      lambda: timer.lambda,
      warm: timer.warm,
      payload: timer.payload,
      locked: !timer.locked
    })
    fetchTimers()
  }

  const activeTimers = timers.filter((t) => !t.expired)
  const expiredTimers = timers.filter((t) => t.expired)

  return (
    <div ref={rootRef} className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between px-3 pt-3 pb-1">
        <div className="flex items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400">
          <span>{activeTimers.length} timer{activeTimers.length !== 1 ? 's' : ''} scheduled</span>
          <DocsLink href={DOCS.timers} />
        </div>
        <button
          onClick={() => setDialogOpen(true)}
          className="text-[11px] text-blue-500 hover:text-blue-600 dark:text-blue-400 dark:hover:text-blue-300"
        >
          + Add Timer
        </button>
      </div>
      {blocked && <TimersBlockedNotice onJump={() => openConfigSection('Triggers')} />}

      {/* Timer list */}
      {activeTimers.length === 0 && expiredTimers.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-4">
          <div className="text-center">
            <p className="text-sm text-neutral-500 dark:text-neutral-400">
              No timers scheduled.
            </p>
            <p className="text-xs text-[var(--adf-ui-text-subtle)] mt-1">
              Add a timer or use the sys_set_timer tool.
            </p>
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto px-3 pb-3 space-y-2">
          {activeTimers.length === 0 && (
            <p className="text-xs text-[var(--adf-ui-text-subtle)] py-2">
              No active timers.
            </p>
          )}
          {activeTimers.map((timer) => (
            <div
              key={timer.id}
              role="group"
              aria-label={`Timer ${timer.id}`}
              onClick={() => openTimer(timer)}
              className={`border border-neutral-200 dark:border-neutral-700 rounded-lg p-3 bg-white dark:bg-neutral-800 ${timer.locked ? '' : 'cursor-pointer hover:border-blue-400'}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                    {new Date(timer.next_wake_at).toLocaleString()}
                  </div>
                  {/* No countdown when it will not fire on schedule (a Stopped agent), same rule as the overview. */}
                  <Countdown text={timerCountdown(timer, gate, formatRelative, timerCtx)} />
                  {timer.payload && (
                    <div className="text-xs text-neutral-600 dark:text-neutral-400 mt-1.5 truncate" title={timer.payload}>
                      {timer.payload}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-1 mt-1.5">
                    <ScheduleBadge schedule={timer.schedule} />
                    <span className="inline-block px-1.5 py-0.5 text-[10px] bg-neutral-100 dark:bg-neutral-700 text-neutral-500 dark:text-neutral-400 rounded">
                      {timer.scope.join(', ')}
                    </span>
                    {timer.scope.includes('agent') && <LoopBadge loop={timer.loop} />}
                    {timer.locked && (
                      <span className="inline-block px-1.5 py-0.5 text-[10px] bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400 rounded">
                        locked
                      </span>
                    )}
                  </div>
                  {timer.lambda && (
                    <div className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1 font-mono truncate" title={timer.lambda}>
                      {timer.lambda}
                    </div>
                  )}
                  {timer.schedule.mode !== 'once' && (
                    <div className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1">
                      Fired {timer.run_count} time{timer.run_count !== 1 ? 's' : ''}
                      {timer.last_fired_at && (
                        <> &middot; last {formatRelative(timer.last_fired_at)}</>
                      )}
                    </div>
                  )}
                  {timer.schedule.mode !== 'once' && (
                    ('end_at' in timer.schedule && timer.schedule.end_at) ||
                    ('max_runs' in timer.schedule && timer.schedule.max_runs)
                  ) && (
                    <div className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-0.5">
                      {('end_at' in timer.schedule && timer.schedule.end_at) && (
                        <>Ends {new Date(timer.schedule.end_at).toLocaleString()}</>
                      )}
                      {('end_at' in timer.schedule && timer.schedule.end_at) &&
                       ('max_runs' in timer.schedule && timer.schedule.max_runs) && ' · '}
                      {('max_runs' in timer.schedule && timer.schedule.max_runs) && (
                        <>Max {timer.schedule.max_runs} runs</>
                      )}
                    </div>
                  )}
                  <div className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1">
                    Created {new Date(timer.created_at).toLocaleString()}
                  </div>
                </div>
                <div className="shrink-0 flex flex-col gap-1" onClick={(event) => event.stopPropagation()}>
                  <button
                    onClick={() => handleToggleLock(timer)}
                    className={`px-2 py-1 text-[10px] rounded ${
                      timer.locked
                        ? 'text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/30'
                        : 'text-[var(--adf-ui-text-subtle)] hover:bg-neutral-100 dark:hover:bg-neutral-700'
                    }`}
                    title={timer.locked ? 'Unlock timer' : 'Lock timer'}
                  >
                    {timer.locked ? 'Unlock' : 'Lock'}
                  </button>
                  <button
                    onClick={() => openTimer(timer)}
                    disabled={timer.locked}
                    className={`px-2 py-1 text-[10px] rounded ${
                      timer.locked
                        ? 'text-[var(--adf-ui-text-disabled)] cursor-not-allowed'
                        : 'text-blue-500 hover:bg-blue-50 dark:hover:bg-blue-900/30'
                    }`}
                    title={timer.locked ? 'Unlock to edit' : 'Edit timer'}
                  >
                    Edit
                  </button>
                  <button
                    onClick={() => handleDelete(timer.id)}
                    disabled={timer.locked}
                    className={`px-2 py-1 text-[10px] rounded ${
                      timer.locked
                        ? 'text-[var(--adf-ui-text-disabled)] cursor-not-allowed'
                        : 'text-red-500 hover:bg-red-50 dark:hover:bg-red-900/30'
                    }`}
                    title={timer.locked ? 'Unlock to delete' : 'Delete timer'}
                  >
                    Delete
                  </button>
                </div>
              </div>
            </div>
          ))}

          {/* Expired timers — completed, kept as history until deleted */}
          {expiredTimers.length > 0 && (
            <div className="pt-2">
              <button
                onClick={() => setShowExpired((v) => !v)}
                className="flex w-full items-center gap-1.5 text-[11px] text-[var(--adf-ui-text-subtle)] hover:text-neutral-600 dark:hover:text-neutral-300"
              >
                <span className="text-[9px]">{showExpired ? '▼' : '▶'}</span>
                <span className="font-medium uppercase tracking-wider">Expired</span>
                <span>({expiredTimers.length})</span>
                <span className="flex-1 border-t border-neutral-200 dark:border-neutral-700" />
              </button>
              {showExpired && (
                <div className="mt-2 space-y-2">
                  {expiredTimers.map((timer) => (
                    <div
                      key={timer.id}
                      className="border border-neutral-200 dark:border-neutral-700 rounded-lg p-3 bg-neutral-50 dark:bg-neutral-800/50 opacity-75"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                            Completed {new Date(timer.last_fired_at ?? timer.next_wake_at).toLocaleString()}
                          </div>
                          {timer.payload && (
                            <div className="text-xs text-neutral-500 dark:text-neutral-400 mt-1.5 truncate" title={timer.payload}>
                              {timer.payload}
                            </div>
                          )}
                          <div className="flex flex-wrap gap-1 mt-1.5">
                            <ScheduleBadge schedule={timer.schedule} />
                            <span className="inline-block px-1.5 py-0.5 text-[10px] bg-neutral-200 dark:bg-neutral-700 text-neutral-500 dark:text-neutral-400 rounded">
                              expired
                            </span>
                            {timer.scope.includes('agent') && <LoopBadge loop={timer.loop} />}
                            {timer.locked && (
                              <span className="inline-block px-1.5 py-0.5 text-[10px] bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400 rounded">
                                locked
                              </span>
                            )}
                          </div>
                          {timer.lambda && (
                            <div className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1 font-mono truncate" title={timer.lambda}>
                              {timer.lambda}
                            </div>
                          )}
                          <div className="text-[10px] text-[var(--adf-ui-text-subtle)] mt-1">
                            {timer.run_count > 0 && <>Fired {timer.run_count} time{timer.run_count !== 1 ? 's' : ''} &middot; </>}
                            Created {new Date(timer.created_at).toLocaleString()}
                          </div>
                        </div>
                        <button
                          onClick={() => handleDelete(timer.id)}
                          disabled={timer.locked}
                          className={`shrink-0 px-2 py-1 text-[10px] rounded ${
                            timer.locked
                              ? 'text-[var(--adf-ui-text-disabled)] cursor-not-allowed'
                              : 'text-red-500 hover:bg-red-50 dark:hover:bg-red-900/30'
                          }`}
                          title={timer.locked ? 'Unlock to delete' : 'Delete expired timer'}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <TimerDialog
        open={dialogOpen}
        onClose={() => { setDialogOpen(false); setEditingTimer(undefined) }}
        onSaved={fetchTimers}
        editTimer={editingTimer}
      />
    </div>
  )
}
