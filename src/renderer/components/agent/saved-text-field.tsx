/**
 * Fields of the config form that are saved when they are left. What is typed
 * is a draft over the saved value it began with: the field shows the saved
 * value while there is no draft, a draft is only written over that same value,
 * and leaving a field that was not edited writes nothing.
 */
import { useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { cleanText } from '../../../shared/utils/review-text'
import { quoted, useDraft } from '../../hooks/useDraft'

export interface SavedText {
  text: string
  onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void
  onBlur: () => void
  /** Why the draft was not written, or null. */
  problem: string | null
  /** Drop the draft: the field shows the saved value again. */
  discard: () => void
  /** Write the draft over what the file has now; null when that is not what is in the way. */
  overwrite: (() => void) | null
}

/**
 * `commit` writes the draft; what it throws is shown and the draft stays.
 * `entry` names the entry the field belongs to, when the list it is in can put another one in its place.
 * `label` names the field in a notice, when its text must not be there.
 */
export function useSavedText(value: string, commit: (text: string) => void, { entry = '', label }: { entry?: string; label?: string } = {}): SavedText {
  const [draft, setDraft] = useState<{ text: string; value: string; entry: string } | null>(null)
  const [problem, setProblem] = useState<{ text: string; changed?: boolean } | null>(null)
  // Settled at once: the field can go away with its draft, in the same update.
  const discard = () => { entryOfDraft.settled = true; setDraft(null); setProblem(null) }
  /** False: the draft is still there, with the reason. */
  const write = (over = false): boolean => {
    if (draft && draft.text !== value) {
      if (draft.entry !== entry || (draft.value !== value && !over)) {
        setProblem({ text: 'Not saved. The file changed while you edited this.', changed: draft.entry === entry })
        return false
      }
      try {
        commit(draft.text)
      } catch (err) {
        setDraft({ ...draft, value })
        setProblem({ text: cleanText((err as Error).message) })
        return false
      }
    }
    discard()
    return true
  }
  // What was refused already is not tried again when the form is left.
  const entryOfDraft = useDraft(draft && draft.text !== value ? label ?? `text ${quoted(draft.text)}` : null, problem ? undefined : write)
  return {
    text: draft?.text ?? value,
    problem: problem?.text ?? null,
    discard,
    overwrite: problem?.changed ? () => { write(true) } : null,
    onChange: (e) => {
      const text = e.target.value
      setDraft((d) => ({ value, entry, ...d, text }))
      setProblem(null)
    },
    onBlur: () => { write() },
  }
}

/** Under the field: why its text is not saved, and what can be done with it. */
export function SavedTextProblem({ field }: { field: SavedText }) {
  if (!field.problem) return null
  return (
    <p role="alert" className="mt-0.5 text-[10px] text-[var(--adf-ui-danger)] [overflow-wrap:anywhere]">
      {field.problem}{' '}
      {field.overwrite && <><button type="button" onClick={field.overwrite} className="underline" title="Save your text over the saved one">Overwrite</button>{' '}</>}
      <button type="button" onClick={field.discard} className="underline" title="Show the saved text again">Discard</button>
    </p>
  )
}

/** A text area or, with `multiline` false, an input. */
export function SavedTextField({ value, onSave, multiline = false, className, placeholder }: {
  value: string
  onSave: (text: string) => void
  multiline?: boolean
  className?: string
  placeholder?: string
}) {
  const field = useSavedText(value, onSave)
  const props = { value: field.text, onChange: field.onChange, onBlur: field.onBlur, className, placeholder }
  return (
    <>
      {multiline ? <textarea {...props} /> : <input type="text" {...props} />}
      <SavedTextProblem field={field} />
    </>
  )
}

/** The items of a comma-separated text. */
export const commaList = (text: string): string[] => text.split(',').map((s) => s.trim()).filter(Boolean)

/** Comma-separated input: the commas stay while it is typed. */
export function CommaSepInput({ value, onChange, className, placeholder }: {
  value: string[]
  onChange: (v: string[]) => void
  className?: string
  placeholder?: string
}) {
  const field = useSavedText(value.join(', '), (text) => {
    const next = commaList(text)
    if (next.join(',') !== value.join(',')) onChange(next)
  })
  return (
    <>
      <input
        type="text"
        className={className}
        placeholder={placeholder}
        value={field.text}
        onChange={field.onChange}
        onBlur={field.onBlur}
        onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Enter') field.onBlur() }}
      />
      <SavedTextProblem field={field} />
    </>
  )
}

/** Number input that allows an empty field while typing. */
export function NumberInput({ value, onChange, min, max, step, placeholder, className, float }: {
  value: number
  onChange: (v: number) => void
  min?: number
  max?: number
  step?: number
  placeholder?: string
  className?: string
  float?: boolean
}) {
  const field = useSavedText(String(value), (text) => {
    const parsed = float ? parseFloat(text) : parseInt(text)
    if (isNaN(parsed)) return
    const next = Math.max(min ?? -Infinity, Math.min(max ?? Infinity, parsed))
    if (next !== value) onChange(next)
  })
  return (
    <>
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={field.text}
        placeholder={placeholder}
        onChange={field.onChange}
        onBlur={field.onBlur}
        className={className ?? 'field-input w-24'}
      />
      <SavedTextProblem field={field} />
    </>
  )
}
