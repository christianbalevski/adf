import { useRef, useState } from 'react'
import type { AdfApi } from '../../../preload/api'
import { modelMemory } from '../../../shared/local-models/memory'
import type { LocalModelsState } from '../../../shared/types/local-models.types'
import { TONE_STROKE } from '../../utils/subscription-usage'
import { ContextMenu } from '../common/ContextMenu'
import { Tooltip } from '../common/Tooltip'
import { UsageRing } from '../common/UsageRing'
import { formatMemory } from './local-models-view'
import { useLocalModels } from './local-models-state'
import { openLocalModels } from './open-local-models'

/** Label and figure of each line: the models together, each model, the machine. */
function memoryRows(state: LocalModelsState): [string, string][] {
  const { models, usedBytes, mostBytes } = modelMemory(state)
  const { memory } = state
  return [
    ['Models', `${formatMemory(usedBytes)} of ${formatMemory(mostBytes)}`],
    ...models.map(({ model, bytes }): [string, string] => [model.name, formatMemory(bytes)]),
    ...(memory ? [['System', `${formatMemory(memory.usedBytes)} of ${formatMemory(memory.totalBytes)}`] as [string, string]] : []),
  ]
}

/** Why the ring is amber; null when it is not. */
function shortText(state: LocalModelsState): string | null {
  if (!modelMemory(state).short) return null
  return state.memory?.high ? 'The system is short of memory.' : 'Models take more than the memory limit.'
}

/** Lines for a tooltip; none while no model is in memory. */
export function memoryTip(state: LocalModelsState | null): string[] {
  if (!state || modelMemory(state).models.length === 0) return []
  const [[, models], ...rest] = memoryRows(state)
  return [`Memory: ${models}`, ...rest.map(([label, value]) => `${label}: ${value}`), shortText(state)].filter((line): line is string => line !== null)
}

export function MemoryRows({ state }: { state: LocalModelsState }) {
  const short = shortText(state)
  return (
    <div className="space-y-1 text-[11px] text-[var(--adf-ui-text-muted)]" data-memory-rows="">
      <p className="font-medium text-[var(--adf-ui-text)]">Memory</p>
      {memoryRows(state).map(([label, value], i) => (
        <div key={`${i} ${label}`} className="flex justify-between gap-4">
          <span className="min-w-0 truncate">{label}</span>
          <span className="shrink-0 tabular-nums">{value}</span>
        </div>
      ))}
      {short && <p className="text-[var(--adf-ui-warning)]">{short}</p>}
    </div>
  )
}

/**
 * In the place of the subscription ring while the open agent uses a local
 * model: how much of their memory the loaded models take, amber when they are
 * over the limit or the machine is short.
 */
export function MemoryPill({ runtimeId, api }: { runtimeId: string; api: AdfApi | undefined }) {
  const { state } = useLocalModels(api)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState<{ x: number; y: number } | null>(null)
  if (!state) return null

  const { usedBytes, mostBytes, short } = modelMemory(state)
  const percent = mostBytes > 0 ? (usedBytes / mostBytes) * 100 : undefined
  const tip = memoryTip(state)
  const toggle = () => {
    const rect = buttonRef.current?.getBoundingClientRect()
    setOpen(open ? null : { x: rect?.left ?? 0, y: (rect?.top ?? 0) - 6 })
  }

  return (
    <>
      <Tooltip tip={tip.length > 0 ? tip.join('\n') : 'Memory: no model loaded'} className="flex" disabled={open !== null}>
        <button
          ref={buttonRef}
          type="button"
          onClick={toggle}
          aria-haspopup="menu"
          aria-expanded={open !== null}
          aria-label={`Model memory: ${formatMemory(usedBytes)} of ${formatMemory(mostBytes)}${short ? ', short' : ''}`}
          className="flex shrink-0 items-center rounded-full p-0.5 hover:bg-[var(--adf-ui-surface-hover)]"
          data-memory-pill={short ? 'short' : 'normal'}
        >
          <UsageRing percent={usedBytes > 0 ? percent : undefined} stroke={TONE_STROKE[short ? 'warn' : 'normal']} />
        </button>
      </Tooltip>
      <ContextMenu position={open} onClose={() => setOpen(null)} placement={{ x: 'start', y: 'above' }} label="Memory" anchor={buttonRef}>
        <div className="w-[min(260px,calc(100vw-24px))] px-3 py-2"><MemoryRows state={state} /></div>
        <div className="my-1 border-t border-hairline" />
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          onClick={() => { setOpen(null); openLocalModels(runtimeId) }}
          className="flex w-full items-center px-3 py-1 text-left text-[11px] text-[var(--adf-ui-text-muted)] outline-none hover:bg-[var(--adf-ui-surface-hover)] hover:text-[var(--adf-ui-text)] focus-visible:bg-[var(--adf-ui-surface-hover)]"
        >
          Local models
        </button>
      </ContextMenu>
    </>
  )
}
