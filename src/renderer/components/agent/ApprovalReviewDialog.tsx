import type { ApprovalView } from '../../../shared/utils/approval-text'
import { Dialog } from '../common/Dialog'
import { Button } from '../ui'
import { ApprovalText, useReadToEnd } from './ApprovalText'

/** One gated call in the review list, whole. */
export interface ReviewCall {
  requestId: string
  view: ApprovalView
}

/**
 * "Review N calls": the pending gated calls of one loop, listed before one
 * confirm approves exactly these, each once. It can be pressed after the end
 * of the list was on screen. Protection overrides are never listed, nor calls
 * that are too long or were shortened; each one is decided on its own card.
 */
export function ApprovalReviewDialog({
  open,
  calls,
  overrideCount,
  leftOut = 0,
  busy,
  error,
  onConfirm,
  onClose
}: {
  open: boolean
  calls: ReviewCall[]
  /** Pending protection overrides, left out of the list. */
  overrideCount: number
  /** Gated calls that the list cannot show in full. */
  leftOut?: number
  busy: boolean
  error: string | null
  onConfirm: () => void
  onClose: () => void
}) {
  const n = calls.length
  // As many as the button that opens it counts.
  const all = n + leftOut
  const { box, read } = useReadToEnd(calls.map((call) => call.requestId).join(' '))
  return (
    <Dialog open={open} onClose={onClose} title={`Review ${all} call${all === 1 ? '' : 's'}`} preventClose={busy} wide>
      <div ref={box} tabIndex={0} className="max-h-[50vh] overflow-y-auto rounded-[var(--adf-ui-container-radius)] border border-[var(--adf-ui-border)]">
        <ul className="divide-y divide-[var(--adf-ui-border)]">
          {calls.map((call) => (
            <li key={call.requestId} className="px-3 py-1.5"><ApprovalText view={call.view} /></li>
          ))}
        </ul>
      </div>
      {overrideCount > 0 && (
        <p className="mt-2 text-[12px] text-[var(--adf-ui-text-muted)]">
          {overrideCount} protection override{overrideCount === 1 ? ' is' : 's are'} not included.
        </p>
      )}
      {leftOut > 0 && (
        <p className="mt-2 text-[12px] text-[var(--adf-ui-text-muted)]">
          {leftOut} call{leftOut === 1 ? ' is' : 's are'} too long to show here and not included.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-[12px] text-[var(--adf-ui-danger)]">{error}</p>
      )}
      <div className="mt-4 flex items-center justify-end gap-2">
        {n > 0 && !read && <span className="text-[12px] text-[var(--adf-ui-text-muted)]">Read to the end to approve</span>}
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="primary" onClick={onConfirm} loading={busy} disabled={busy || n === 0 || !read}>
          Approve {n} call{n === 1 ? '' : 's'}
        </Button>
      </div>
    </Dialog>
  )
}
