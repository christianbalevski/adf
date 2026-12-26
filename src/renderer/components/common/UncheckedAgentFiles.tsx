import type { UncheckedAgentFile } from '../../../shared/types/host-bindings.types'
import { cleanText } from '../../../shared/utils/review-text'

/** The agent files that a list in Settings could not read, and why. Nothing when it read all. */
export function UncheckedAgentFiles({ files, className = '' }: { files: UncheckedAgentFile[]; className?: string }) {
  if (files.length === 0) return null
  return (
    <div className={`space-y-1 text-xs text-[var(--adf-ui-text)] ${className}`}>
      <p>These agent files could not be checked:</p>
      {files.map(file => (
        <p key={file.filePath}>
          <span dir="ltr" className="break-all font-mono">{cleanText(file.filePath)}</span> <span className="break-words text-[var(--adf-ui-text-muted)]">{cleanText(file.reason)}</span>
        </p>
      ))}
    </div>
  )
}
