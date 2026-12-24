import { fileText } from '../../../shared/utils/review-text'
import type { RuntimeCopyNote } from './runtime-mcp-servers'

/** What "Add to runtime" changes. Text from the agent file is filtered, shortened and set apart from ADF's own wording. */
export function RuntimeCopyNotes({ notes }: { notes: RuntimeCopyNote[] }) {
  return (
    <div className="space-y-2 break-words">
      {notes.map((note, n) => (
        <p key={n}>
          {note.map((part, i) => {
            if (typeof part === 'string') return part
            const { text, shortenedFrom } = fileText(part.fileText)
            return (
              <span key={i}>
                <code className="font-mono break-all rounded border border-[var(--adf-ui-border)] bg-neutral-100 dark:bg-neutral-800 px-1">{text}</code>
                {shortenedFrom !== undefined && <span className="italic"> shortened, {shortenedFrom} characters</span>}
              </span>
            )
          })}
        </p>
      ))}
    </div>
  )
}
