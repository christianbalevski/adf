/** The middleware of one point of the config form: an ordered list of "<path>:<functionName>" references. */
import { useState, type ReactNode } from 'react'
import type { MiddlewareRef } from '../../../shared/types/adf-v02.types'
import { parseMiddlewareRef } from '../../../shared/utils/middleware-ref'
import { useRowKeys } from '../../hooks/useRowKeys'
import { SavedTextProblem, useSavedText } from './saved-text-field'

/** Saved when it is left, and only when it is complete: a runtime rejects everything at the point of an invalid reference. */
function MiddlewareRow({ value, placeholder, onSave, onRemove }: {
  value: string
  placeholder: string
  onSave: (lambda: string) => void
  onRemove: () => void
}) {
  const field = useSavedText(value, (text) => {
    if (!parseMiddlewareRef(text.trim())) throw new Error(`Not saved. Enter a file and a function, for example ${placeholder}.`)
    onSave(text.trim())
  })
  return (
    <div className="mb-1">
      <div className="flex gap-1 items-center">
        <input
          type="text"
          value={field.text}
          onChange={field.onChange}
          onBlur={field.onBlur}
          onKeyDown={(e) => { if (e.key === 'Enter') field.onBlur() }}
          placeholder={placeholder}
          className="flex-1 px-2 py-1 text-xs font-mono border border-neutral-300 dark:border-neutral-600 dark:bg-neutral-700 dark:text-neutral-100 rounded-md focus:outline-none focus:border-blue-400"
        />
        <button
          onClick={() => { field.discard(); onRemove() }}
          aria-label="Remove middleware"
          className="text-xs text-red-400 hover:text-red-600 px-1"
        >
          &times;
        </button>
      </div>
      <SavedTextProblem field={field} />
    </div>
  )
}

export function MiddlewareList({ label, refs = [], placeholder, onChange }: {
  label: ReactNode
  refs?: MiddlewareRef[]
  placeholder: string
  onChange: (refs: MiddlewareRef[] | undefined) => void
}) {
  const rows = useRowKeys(refs)
  /** A new row is not in the config until it is complete. */
  const [adding, setAdding] = useState(false)
  return (
    <div>
      <div className="flex items-center justify-between mb-0.5">
        {label}
        <button onClick={() => setAdding(true)} className="text-[10px] text-blue-500 hover:text-blue-700 font-medium">
          + Add
        </button>
      </div>
      {refs.map((ref, i) => (
        <MiddlewareRow
          key={rows.keys[i]}
          value={ref.lambda}
          placeholder={placeholder}
          onSave={(lambda) => onChange(refs.map((r, j) => j === i ? { ...r, lambda } : r))}
          onRemove={() => {
            rows.removeAt(i)
            onChange(refs.length > 1 ? refs.filter((_, j) => j !== i) : undefined)
          }}
        />
      ))}
      {adding && (
        <MiddlewareRow
          value=""
          placeholder={placeholder}
          onSave={(lambda) => {
            setAdding(false)
            rows.append()
            onChange([...refs, { lambda }])
          }}
          onRemove={() => setAdding(false)}
        />
      )}
    </div>
  )
}
