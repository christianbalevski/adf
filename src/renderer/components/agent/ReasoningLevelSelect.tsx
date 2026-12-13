import { useEffect, useState } from 'react'
import type { ReasoningLevels } from '../../../shared/types/provider.types'

/** Suggested when the model's levels are unknown; any other name can be typed. */
export const COMMON_REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const ON_NO_LEVEL = '__on__'

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** True when the model takes a reasoning token budget, or its levels are unknown. */
export function takesReasoningBudget(levels: ReasoningLevels | undefined): boolean {
  return !levels || levels.budget === true
}

/**
 * The reasoning level picker: the model's own levels in the provider's words.
 * `onChange(null)` turns reasoning off (the config is removed), `''` keeps it
 * on with no level, any other string is the level, stored and sent as is.
 */
export function ReasoningLevelSelect({ levels, value, enabled, onChange, className = 'field-input' }: {
  /** The model's levels; undefined when unknown (not listed, or still loading). */
  levels?: ReasoningLevels
  /** The stored level. */
  value?: string
  /** A reasoning config is stored. */
  enabled: boolean
  onChange: (level: string | null) => void
  className?: string
}) {
  if (!levels) return <LevelTextInput value={value ?? ''} enabled={enabled} onChange={onChange} className={className} />

  const listed = levels.levels
  const unlisted = value && !listed.includes(value) ? value : undefined
  // On without a level: the provider's default applies, or a token budget alone.
  const showOnNoLevel = listed.length === 0 || (enabled && !value)
  return (
    <select
      value={!enabled ? '' : value || ON_NO_LEVEL}
      onChange={(e) => {
        const v = e.target.value
        onChange(v === '' ? null : v === ON_NO_LEVEL ? '' : v)
      }}
      className={className}
    >
      <option value="">Off</option>
      {showOnNoLevel && <option value={ON_NO_LEVEL}>On (no level)</option>}
      {listed.map((level) => (
        <option key={level} value={level}>{capitalize(level)}{level === levels.default ? ' (default)' : ''}</option>
      ))}
      {unlisted && <option value={unlisted}>{unlisted} (not listed for this model)</option>}
    </select>
  )
}

/** Free-text level, committed on Enter or blur so a half-typed name is never saved. Empty = off. */
function LevelTextInput({ value, enabled, onChange, className }: { value: string; enabled: boolean; onChange: (level: string | null) => void; className: string }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => { setDraft(value) }, [value])
  const commit = () => {
    const level = draft.trim()
    if (level !== value) onChange(level || null)
  }
  return (
    <>
      <input
        type="text"
        list="adf-reasoning-levels"
        value={draft}
        placeholder={enabled ? 'No level' : 'Off'}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') setDraft(value)
        }}
        className={`${className} w-28 font-mono`}
      />
      <datalist id="adf-reasoning-levels">
        {COMMON_REASONING_LEVELS.map((level) => <option key={level} value={level} />)}
      </datalist>
    </>
  )
}
