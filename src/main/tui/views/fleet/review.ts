// The review dialogs of the terminal app: their overlay kinds and props.

import type { ReviewInfo } from '../../api/types'

export const LIMIT_ACCESS_OVERLAY = 'fleet.limit-access'

export interface LimitAccessOverlayProps {
  name: string
  /** Empty: it only says so, and nothing is asked. */
  changes: string[]
  /** What limited access leaves as it is. */
  remaining: string[]
  /** It runs: it stops first. */
  stops: boolean
  onResolve: (confirmed: boolean) => void
}

export const REVIEW_OVERLAY = 'fleet.review'

export interface ReviewOverlayProps {
  filePath: string
  info: ReviewInfo
  notice?: string
  /** What the owner chose; null when they declined. */
  onResolve: (choice: { limitAccess: boolean } | null) => void
}
