import { useEffect, useState } from 'react'
import { Dialog } from '../common/Dialog'
import { usePrefersReducedMotion } from '../orbital/orbital-env'
import { pickSuggestions } from './suggestions'

// Keep the labels short enough to read in place. Picking one fills the
// draft with a concrete, editable task. More ideas draws from the full pool.
const IDEAS = [
  ['Organize my notes', 'Keep an index of the notes I send you by topic. Link related notes and flag open questions.'],
  ['Plan my week', 'Every Monday, help me pick three priorities and plan my week around them.'],
  ['Build a tracker', 'Build a page for my projects. Show the next step, owner and deadline for each one, and update it as I send you news.'],
  ['Watch a website', 'Watch a website I give you and tell me when its content changes. Include a short summary of what changed.'],
  ['Track receipts', 'Turn the receipts I send you into a spreadsheet and total the expenses by category each month.'],
  ['Quiz me daily', 'Make a short daily quiz from the notes I send you. Revisit questions I missed.'],
  ['Draft replies', 'Draft a reply to each email I forward you and ask me to review it.'],
  ['Follow a topic', 'Send me a weekly digest of new research on a topic I choose. Include links to the sources.'],
  ['Find duplicates', 'Whenever I give you a folder, list duplicate files and how much space they take. Leave the files alone.'],
  ['Make a trip plan', 'Turn the travel confirmations I forward you into a day-by-day itinerary and flag any gaps.'],
  ['Track prices', 'Track prices for the products I send you and alert me when one drops below my budget.'],
  ['Summarize PDFs', 'Keep an index of the PDFs I give you with a short summary and the key dates in each one.'],
] as const

const ROTATE_MS = 12_000

/** Replace one label per idle interval. A pointer, keyboard focus or a draft
 * holds every target still. Starting again always gives a full reading interval. */
export function SuggestionRow({ compact, paused, disabled, onPick, onHide }: {
  compact: boolean
  paused: boolean
  disabled: boolean
  onPick: (s: string) => void
  onHide: () => void
}) {
  const reduce = usePrefersReducedMotion()
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  const [more, setMore] = useState<string[]>([])
  const [step, setStep] = useState(0)
  const held = disabled || paused || reduce || hover || focus || more.length > 0
  useEffect(() => {
    if (held) return
    let timer: ReturnType<typeof setInterval> | undefined
    const resume = () => {
      clearInterval(timer)
      if (!document.hidden) timer = setInterval(() => setStep(n => n + 1), ROTATE_MS)
    }
    resume()
    document.addEventListener('visibilitychange', resume)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [held])

  const count = compact ? 2 : 3
  return (
    <div
      role="group"
      aria-label="Suggestions"
      className={`home-ideas flex items-center justify-center gap-1.5 text-[13px] text-[var(--ink-muted)] ${compact ? 'phone-suggestions' : 'mt-4'}`}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
    >
      {Array.from({ length: count }, (_, slot) => {
        // At step 1 only slot 0 advances, at step 2 only slot 1, etc.
        const index = slot + count * Math.ceil((step - slot) / count)
        const [label, prompt] = IDEAS[index % IDEAS.length]
        return (
          <button key={slot} type="button" disabled={disabled} onClick={() => onPick(prompt)}
            className="home-idea h-8 w-[136px] min-w-0 truncate rounded-lg bg-[var(--paper-sunken)] px-1 transition-colors hover:bg-[var(--adf-ui-surface-hover)] hover:text-[var(--ink)]">
            <span key={label}>{label}</span>
          </button>
        )
      })}
      <button type="button" aria-haspopup="dialog" disabled={disabled} onClick={() => setMore(pickSuggestions(6))}
        className="h-8 shrink-0 rounded-md px-2 text-[var(--adf-ui-accent)] hover:bg-[var(--adf-ui-accent-subtle)]">
        {compact ? 'More' : 'More ideas'} <span aria-hidden>›</span>
      </button>
      {!compact && <button type="button" aria-label="Hide suggestions" onClick={onHide}
        className="h-8 w-8 shrink-0 rounded-md text-[var(--ink-faint)] hover:bg-[var(--adf-ui-surface-hover)]">×</button>}
      {more.length > 0 && (
        <Dialog title="More ideas" open onClose={() => setMore([])}>
          <p className="mb-2 text-[var(--ink-muted)]">Choose an idea to add it to your draft.</p>
          <div className="divide-y divide-[var(--rule)]">
            {more.map(prompt => (
              <button key={prompt} type="button" onClick={() => { setMore([]); onPick(prompt) }}
                className="block min-h-11 w-full rounded-md px-2 py-2 text-left text-[14px] hover:bg-[var(--adf-ui-surface-hover)]">
                {prompt}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => setMore(pickSuggestions(6, Math.random, new Set(more)))}
            className="mt-2 min-h-11 rounded-md px-2 text-[var(--adf-ui-accent)] hover:bg-[var(--adf-ui-accent-subtle)]">
            Show other ideas
          </button>
        </Dialog>
      )}
    </div>
  )
}
