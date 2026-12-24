import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import { cleanText } from '../../shared/utils/review-text'
import { useDocumentStore } from '../stores/document.store'
import { isAgentSwitching, registerPreSwitchFlush } from '../stores/editor-tabs.store'
import { agentNameOf, reportFailure } from '../stores/failure-notices.store'

/**
 * Text typed into a panel and not saved yet. It belongs to the agent it was
 * typed for: the panels are keyed by the opened document, so it goes away
 * with them, and what was not written then is said in a notice.
 */
export interface DraftEntry {
  /** What is not saved, for the notice; null when nothing is. */
  what: string | null
  /** Writes it; false: it could not be written. */
  commit?: () => boolean
  /** The agent it was typed for. */
  agent: string
  /** Written, or already said, since the last render. */
  settled: boolean
  /** The document (viewGeneration) it was given up with: the owner was asked. If that one stays open after all, it still counts. */
  discardedWith: number | null
  /** It is being written (writeDraft): neither lost nor to be asked about. */
  writing?: Promise<boolean>
  /** The form says it itself, with the reason. */
  saidByForm?: boolean
}

/** The drafts of one form, which writes them when it is left. */
export interface DraftScope {
  entries: Set<DraftEntry>
  agent: string
}

/** Every draft on screen. */
const mounted = new Set<DraftEntry>()

let unloadAnswered = false

/** The owner has just been asked, and this window closes now: its next unload is not held. */
export function letWindowUnload(): void {
  unloadAnswered = true
}

/** A closed or reloaded window: the browser, or Studio's main process (unsaved-edits.ts), asks. */
function holdUnload(event: Event): void {
  const left = unsavedDrafts().names.length > 0
  if (left && !unloadAnswered) event.preventDefault()
  unloadAnswered = false
}

export const DraftScopeContext = createContext<DraftScope | null>(null)

/**
 * `what`: null, or what is not saved yet. Never a secret: it is shown and logged.
 * `ofForm`: for the component that provides the form's scope itself.
 */
export function useDraft(what: string | null, commit?: () => boolean, ofForm?: DraftScope): DraftEntry {
  const inForm = useContext(DraftScopeContext)
  const scope = ofForm ?? inForm
  const openName = useDocumentStore((s) => (s.filePath ? agentNameOf(s.filePath) : ''))
  const ref = useRef<DraftEntry>({ what: null, agent: '', settled: false, discardedWith: null })
  const entry = ref.current
  if (what === null) entry.agent = ''
  else if (!entry.agent) entry.agent = scope?.agent || openName
  entry.what = what
  entry.commit = commit
  entry.settled = false
  useLayoutEffect(() => {
    if (mounted.size === 0) window.addEventListener('beforeunload', holdUnload)
    mounted.add(entry)
    scope?.entries.add(entry)
    return () => {
      mounted.delete(entry)
      if (mounted.size === 0) window.removeEventListener('beforeunload', holdUnload)
      scope?.entries.delete(entry)
      reportDraft(entry)
    }
  }, [scope, entry])
  return entry
}

/** The owner gave it up with its agent, which is closed or being closed. */
export function wasDiscarded(entry: DraftEntry): boolean {
  return entry.discardedWith !== null && (isAgentSwitching() || entry.discardedWith !== useDocumentStore.getState().viewGeneration)
}

/** Writes a draft that Enter or leaving its field saves, once. An agent switch waits for it; `write` answers false when it was not written. */
export async function writeDraft(entry: DraftEntry, write: () => Promise<boolean>): Promise<void> {
  if (entry.writing || wasDiscarded(entry)) return
  const { what } = entry
  entry.writing = write().catch((err: unknown) => { reportFailure(cleanText(`${what} not saved`), err); return false })
  const release = registerPreSwitchFlush(() => entry.writing)
  const written = await entry.writing
  release()
  entry.writing = undefined
  if (written) entry.settled = true
}

function reportDraft(entry: DraftEntry): void {
  if (entry.what === null || entry.writing || entry.saidByForm || entry.settled || wasDiscarded(entry)) return
  entry.settled = true
  reportFailure(cleanText(`${entry.agent ? `${entry.agent}: ` : ''}${entry.what} not saved`))
}

/** Write the drafts that can be written. The others stay in their fields. */
export function commitDrafts({ entries }: Pick<DraftScope, 'entries'>): void {
  for (const entry of [...entries]) {
    if (entry.what !== null && !entry.settled && entry.commit?.()) entry.settled = true
  }
}

/** The form goes away: its drafts are written, when `canWrite`, or said. */
export function leaveDrafts(scope: DraftScope, canWrite: boolean): void {
  if (canWrite) commitDrafts(scope)
  for (const entry of [...scope.entries]) reportDraft(entry)
}

/**
 * Before everything on screen goes away (another agent, a closed window):
 * writes what can be written and answers what is left, for a question that
 * can still be answered with no. `discard` is that answer's yes.
 */
export function unsavedDrafts(): { names: string[]; discard: () => void } {
  commitDrafts({ entries: mounted })
  const left = [...mounted].filter((entry) => entry.what !== null && !entry.settled)
  return { names: left.map((entry) => cleanText(entry.what!)), discard: () => { for (const entry of left) entry.discardedWith = useDocumentStore.getState().viewGeneration } }
}

/** Typed text, short enough for a notice. */
export const quoted = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return `"${line.length > 80 ? `${line.slice(0, 80)}…` : line}"`
}
