// The review dialogs of the terminal app: their overlay kinds and props.

import type { ReviewInfo } from '../../api/types'

export const AGENT_CHANGE_OVERLAY = 'fleet.agent-change'

/** Limited access or a claim, for an agent that is accepted already. */
export interface AgentChangeOverlayProps {
  title: string
  /** The verb of its key. */
  action: string
  name: string
  /** Empty: it only says so, and nothing is asked. */
  changes: string[]
  /** Shown instead of the changes when there are none. */
  nothing: string
  /** What it leaves as it is. */
  remaining: string[]
  note?: string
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
