import type { PendingNotificationKind } from './types/ipc.types'

/** What one device chose for its push alerts. Kept by the daemon, per device. */
export interface PushChoices {
  approvals: boolean
  questions: boolean
  finished: boolean
  /** Agent names and message or tool previews in the alert. */
  previews: boolean
}

export const PUSH_CHOICE_FOR: Record<PendingNotificationKind, Exclude<keyof PushChoices, 'previews'>> = {
  approval: 'approvals',
  ask: 'questions',
  finished: 'finished',
}

export interface BrowserPushStatus extends PushChoices {
  publicKey: string
  enabled: boolean
}
